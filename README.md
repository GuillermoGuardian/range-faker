# range-faker

A Fastly Compute worker that adds `Range` request support for origins that don't natively support it.

## Problem

Fastly's [segmented caching](https://www.fastly.com/documentation/guides/concepts/edge-state/cache/segmented-caching/) splits large objects into chunks and fetches each one with a `Range` request. If your origin doesn't support `Range` requests, segmented caching breaks.

## Solution

This worker intercepts the `Range` requests from Fastly's edge, fetches the full file from origin (without the `Range` header), slices the requested byte range in memory, and returns a proper `206 Partial Content` response.

```
Fastly Edge (segmented caching ON)
    ↓  Range: bytes=0-1048575
Compute worker (this)
    ↓  GET /video.mp4  (no Range header)
Origin
    ↑  200 OK + full file
Worker slices bytes 0–1048575
    ↑  206 Partial Content ✓
Fastly Edge caches the segment and requests the next one
```

## Configuration

In `src/index.js`, adjust these constants:

| Constant | Default | Description |
|---|---|---|
| `ORIGIN_BACKEND` | `"origin_backend"` | Backend name as defined in Fastly Console |
| `CACHE_TTL_SECONDS` | `86400` | How long the worker caches the full origin response (seconds) |
| `MAX_OBJECT_BYTES` | `200 MB` | Maximum file size the worker will handle in memory |

## Limitations

Files larger than ~200 MB may exceed worker memory. Options:

- **Increase Fastly's segment size** — configure in VCL: `set bereq.http.Fastly-Segment-Size = "10485760";`
- **Add Range support at origin** — an Nginx/Apache proxy in front of origin eliminates the problem entirely.
- **Streaming approach** — use `TransformStream` to discard unwanted bytes without buffering the full file.

## Setup

```shell
npm install
```

Run locally:

```shell
npm run start
```

Deploy to Fastly:

```shell
npm run deploy
```

## Supported Range formats (RFC 7233)

| Format | Example | Description |
|---|---|---|
| Normal | `bytes=0-1048575` | Explicit start and end |
| Open-ended | `bytes=2097152-` | From offset to end of file |
| Suffix | `bytes=-524288` | Last N bytes |
