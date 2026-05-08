/// <reference types="@fastly/js-compute" />
//
// Fastly Compute Worker — Range Faker
// ─────────────────────────────────────────────────────────────────────────────
// Problema : El origin NO soporta Range requests.
// Solución : Este worker recibe los Range requests que genera el segmented
//            caching de Fastly, hace un GET completo al origin sin Range,
//            y devuelve un 206 Partial Content legítimo con los bytes exactos.
//
// Flujo:
//   Fastly Edge (segmented caching ON)
//       ↓  Range: bytes=0-1048575
//   Este Compute worker
//       ↓  GET /video.mp4  (sin Range header)
//   Origin real
//       ↑  200 OK + archivo completo
//   Worker corta bytes 0-1048575
//       ↑  206 Partial Content  ✓
//   Fastly Edge cachea el segmento y pide el siguiente
// ─────────────────────────────────────────────────────────────────────────────

import { CacheOverride } from "fastly:cache-override";

// ── Configuración ─────────────────────────────────────────────────────────────

// Nombre exacto del backend en Fastly Console → tu servicio → Origins
const ORIGIN_BACKEND = "origin_backend";

// TTL para cachear la respuesta completa del origin dentro del worker (segundos)
const CACHE_TTL_SECONDS = 86400; // 24 horas

// Límite de objeto en memoria: 200MB
// Para archivos mayores necesitarías un approach de streaming (ver nota final)
const MAX_OBJECT_BYTES = 200 * 1024 * 1024;

// Headers del origin que queremos preservar en la respuesta hacia Fastly
const PASSTHROUGH_HEADERS = [
  "Content-Type",
  "Last-Modified",
  "ETag",
  "Cache-Control",
  "Expires",
  "Content-Disposition",
  "X-Amz-Request-Id",      // S3
  "X-GUploader-UploadID",  // Google Cloud Storage
];

// ── Entry point ───────────────────────────────────────────────────────────────

addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request));
});

// ── Handler principal ─────────────────────────────────────────────────────────

async function handleRequest(request) {
  try {
    // HEAD: responder con metadata sin bajar el body
    if (request.method === "HEAD") {
      return handleHeadRequest(request);
    }

    // Solo GET es válido para descarga de archivos
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    // Parsear el Range header que envía el segmented caching de Fastly
    const rangeHeader  = request.headers.get("Range");
    const parsedRange  = rangeHeader ? parseRangeHeader(rangeHeader) : null;

    // ── Paso 1: fetch completo desde origin (sin Range) ───────────────────
    const originResponse = await fetchFullFileFromOrigin(request);

    if (!originResponse.ok) {
      return new Response(`Origin error: ${originResponse.statusText}`, {
        status: originResponse.status,
      });
    }

    // ── Paso 2: si no había Range, devolver el archivo completo ───────────
    if (!parsedRange) {
      return buildFullResponse(originResponse);
    }

    // ── Paso 3: leer el body completo en memoria ──────────────────────────
    const fullBody   = await originResponse.arrayBuffer();
    const totalBytes = fullBody.byteLength;

    if (totalBytes > MAX_OBJECT_BYTES) {
      console.error(`Object too large: ${totalBytes} bytes. MAX: ${MAX_OBJECT_BYTES}`);
      return new Response("Object exceeds worker memory limit", { status: 503 });
    }

    // ── Paso 4: resolver bytes absolutos del range ────────────────────────
    const resolved = resolveRange(parsedRange, totalBytes);

    if (!resolved) {
      // RFC 7233: responder 416 con Content-Range indicando el tamaño real
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${totalBytes}` },
      });
    }

    // ── Paso 5: cortar y devolver 206 ────────────────────────────────────
    const { start, end } = resolved;
    const slicedBody     = fullBody.slice(start, end + 1);

    return build206Response(originResponse, slicedBody, start, end, totalBytes);

  } catch (err) {
    console.error("Unhandled worker error:", err?.message ?? err);
    return new Response("Internal worker error", { status: 500 });
  }
}

// ── Fetch completo desde origin ────────────────────────────────────────────────

async function fetchFullFileFromOrigin(request) {
  // Copiar headers pero eliminar todo lo relacionado con Range
  const cleanHeaders = new Headers(request.headers);
  cleanHeaders.delete("Range");
  cleanHeaders.delete("If-Range");

  // CacheOverride: el worker cacheará la respuesta completa del origin
  // para no volver a descargarlo en cada segmento que pida Fastly
  const cacheOverride = new CacheOverride("override", {
    ttl:                CACHE_TTL_SECONDS,
    staleWhileRevalidate: 3600,  // sirve stale mientras revalida
  });

  return fetch(
    new Request(request.url, {
      method:  "GET",
      headers: cleanHeaders,
    }),
    {
      backend:       ORIGIN_BACKEND,
      cacheOverride,
    }
  );
}

// ── HEAD request handler ───────────────────────────────────────────────────────

async function handleHeadRequest(request) {
  const cleanHeaders = new Headers(request.headers);
  cleanHeaders.delete("Range");
  cleanHeaders.delete("If-Range");

  const originResponse = await fetch(
    new Request(request.url, { method: "HEAD", headers: cleanHeaders }),
    { backend: ORIGIN_BACKEND }
  );

  const headers = buildCommonHeaders(originResponse);
  headers.set("Accept-Ranges", "bytes"); // declarar soporte aunque origin no lo haga

  return new Response(null, { status: originResponse.status, headers });
}

// ── Construcción de respuestas ─────────────────────────────────────────────────

// 200 OK — request sin Range (passthrough)
function buildFullResponse(originResponse) {
  const headers = buildCommonHeaders(originResponse);
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Range-Faker",  "passthrough");

  return new Response(originResponse.body, { status: 200, headers });
}

// 206 Partial Content — bytes cortados con precisión quirúrgica 🔪
function build206Response(originResponse, slicedBody, start, end, totalSize) {
  const headers = buildCommonHeaders(originResponse);

  headers.set("Content-Range",  `bytes ${start}-${end}/${totalSize}`);
  headers.set("Content-Length", String(slicedBody.byteLength));
  headers.set("Accept-Ranges",  "bytes");
  headers.set("X-Range-Faker",  "sliced"); // útil para debugging en Fastly logs

  return new Response(slicedBody, { status: 206, headers });
}

// Copiar headers relevantes del origin hacia la respuesta final
function buildCommonHeaders(originResponse) {
  const headers = new Headers();

  for (const name of PASSTHROUGH_HEADERS) {
    const value = originResponse.headers.get(name);
    if (value) headers.set(name, value);
  }

  return headers;
}

// ── Parser de Range header (RFC 7233) ─────────────────────────────────────────
//
// Formatos soportados:
//   bytes=0-1048575       → range normal
//   bytes=2097152-        → open-ended (hasta el final)
//   bytes=-524288         → suffix range (últimos N bytes)
//
// Fastly segmented caching siempre envía ranges normales,
// pero cubrimos todos los casos por completitud.

function parseRangeHeader(rangeHeader) {
  if (!rangeHeader?.startsWith("bytes=")) return null;

  const spec = rangeHeader.slice(6); // quitar "bytes="

  // Multi-range (bytes=0-100,200-300) — Fastly nunca lo envía, pero por si acaso
  if (spec.includes(",")) {
    console.warn("Multi-range request received — not supported, returning full file");
    return null;
  }

  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) return null;

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr   = spec.slice(dashIdx + 1).trim();

  // Suffix range: bytes=-N
  if (startStr === "") {
    const suffixLen = parseInt(endStr, 10);
    if (isNaN(suffixLen) || suffixLen <= 0) return null;
    return { type: "suffix", suffixLen };
  }

  const start = parseInt(startStr, 10);
  if (isNaN(start) || start < 0) return null;

  // Open-ended: bytes=N-
  if (endStr === "") {
    return { type: "open", start };
  }

  // Normal: bytes=N-M
  const end = parseInt(endStr, 10);
  if (isNaN(end) || end < start) return null;

  return { type: "range", start, end };
}

// Convierte el range parseado en { start, end } absolutos
// Retorna null si el range no es satisfiable (RFC 7233 §2.1)
function resolveRange(parsed, totalSize) {
  if (!parsed) return null;

  let start, end;

  switch (parsed.type) {
    case "suffix":
      start = Math.max(0, totalSize - parsed.suffixLen);
      end   = totalSize - 1;
      break;

    case "open":
      start = parsed.start;
      end   = totalSize - 1;
      break;

    case "range":
      start = parsed.start;
      end   = Math.min(parsed.end, totalSize - 1); // nunca pasar del EOF
      break;

    default:
      return null;
  }

  // Range insatisfiable
  if (start >= totalSize || start < 0 || end < start) return null;

  return { start, end };
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTA SOBRE ARCHIVOS MAYORES A 200MB
// ─────────────────────────────────────────────────────────────────────────────
// Este worker carga el archivo completo en memoria (ArrayBuffer) para poder
// cortarlo con .slice(). Para archivos muy grandes (>200MB) esto puede exceder
// la memoria del worker de Fastly Compute (~256MB por invocación).
//
// Opciones para archivos enormes:
//
// 1. Aumentar el chunk size de Fastly segmented caching:
//    Fastly parte en segmentos de 1MB por defecto. Si aumentas el segmento
//    a 10MB, el worker maneja 10MB por invocación — mucho más manejable.
//    Configúralo en VCL con: set bereq.http.Fastly-Segment-Size = "10485760";
//
// 2. Hacer que el origin soporte Range aunque sea parcialmente:
//    Si puedes poner un proxy local en origin (Nginx, Apache), esa sería
//    la Opción 2 de la arquitectura y elimina el problema completamente.
//
// 3. Streaming con TransformStream (avanzado):
//    Si conoces el Content-Length de antemano (via HEAD previo), puedes
//    hacer streaming del body y descartar los bytes que no necesitas,
//    sin cargar el archivo completo en memoria. Más complejo pero escala.
// ─────────────────────────────────────────────────────────────────────────────