#!/usr/bin/env node
/**
 * Minimal configurable Mock WebDAV server for testing resumable downloads.
 *
 * Not shipped with the app. Serves one file (--file) at a configurable WebDAV
 * path and supports controllable Range/error behaviours for Android/Windows
 * manual and automated verification.
 *
 * Usage:
 *   node scripts/mock-webdav-server.mjs --port 8787 --file ./sample.bin
 *   node scripts/mock-webdav-server.mjs --port 8787 --file ./sample.bin --mode ignore-range
 *
 * Runtime control:
 *   GET  /__requests                  -> recorded request log (Range headers, status, bytes)
 *   POST /__reset                     -> clear request log
 *   GET  /__config                    -> current config
 *   POST /__config  { "mode": "range" | "ignore-range" | "drop-after" | "slow" | "error" | "missing",
 *                     "dropAfter": 1024, "chunkDelayMs": 50, "chunkSize": 16384,
 *                     "etag": "...", "errorStatus": 500 }
 *
 * Query overrides on the file path:
 *   ?mode=ignore-range&etag=abc&dropAfter=1000
 *
 * WebDAV path defaults to /readany/data/books/Mock%20Book/mock-book.epub; pass
 * --path to match another path (or set any path ending in .epub to serve the file).
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

function parseArgs(argv) {
  const args = {
    port: 8787,
    file: "",
    path: "/readany/data/books/Mock Book/mock-book.epub",
    mode: "range",
    dropAfter: 0,
    chunkDelayMs: 0,
    chunkSize: 16 * 1024,
    etag: "mock-etag-1",
    errorStatus: 500,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--port" && value) args.port = Number(value);
    else if (key === "--file" && value) args.file = value;
    else if (key === "--path" && value) args.path = value;
    else if (key === "--mode" && value) args.mode = value;
    else if (key === "--drop-after" && value) args.dropAfter = Number(value);
    else if (key === "--chunk-delay" && value) args.chunkDelayMs = Number(value);
    else if (key === "--chunk-size" && value) args.chunkSize = Number(value);
    else if (key === "--etag" && value) args.etag = value;
  }
  return args;
}

const cli = parseArgs(process.argv.slice(2));
const content = cli.file ? readFileSync(cli.file) : Buffer.alloc(128 * 1024, 0x61);
const config = {
  mode: cli.mode,
  dropAfter: cli.dropAfter,
  chunkDelayMs: cli.chunkDelayMs,
  chunkSize: cli.chunkSize,
  etag: cli.etag,
  errorStatus: cli.errorStatus,
};
let lastModified = new Date().toUTCString();
const requests = [];

function normalizePath(p) {
  try {
    return decodeURIComponent(p).replace(/\/+$/, "");
  } catch {
    return p.replace(/\/+$/, "");
  }
}

function parseRangeHeader(header, total) {
  if (!header) return null;
  const match = /bytes=(\d*)-(\d*)/.exec(header);
  if (!match) return null;
  const start = match[1] ? Number.parseInt(match[1], 10) : 0;
  const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return null;
  return { start, end };
}

function record(entry) {
  requests.push({ ts: new Date().toISOString(), ...entry });
  if (requests.length > 500) requests.shift();
}

function getEffectiveConfig(url) {
  const params = url.searchParams;
  return {
    mode: params.get("mode") ?? config.mode,
    dropAfter: params.has("dropAfter") ? Number(params.get("dropAfter")) : config.dropAfter,
    chunkDelayMs: params.has("chunkDelayMs")
      ? Number(params.get("chunkDelayMs"))
      : config.chunkDelayMs,
    chunkSize: params.has("chunkSize") ? Number(params.get("chunkSize")) : config.chunkSize,
    etag: params.get("etag") ?? config.etag,
    errorStatus: params.has("errorStatus")
      ? Number(params.get("errorStatus"))
      : config.errorStatus,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function propfindXml(path) {
  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${encodeURI(path)}</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <D:getcontentlength>${content.length}</D:getcontentlength>
        <D:getlastmodified>${lastModified}</D:getlastmodified>
        <D:getetag>"${config.etag}"</D:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const method = (req.method ?? "GET").toUpperCase();

  if (url.pathname === "/__requests" && method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(requests, null, 2));
    return;
  }
  if (url.pathname === "/__reset" && method === "POST") {
    requests.length = 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }
  if (url.pathname === "/__config") {
    if (method === "POST") {
      const body = await readBody(req);
      try {
        const patch = JSON.parse(body || "{}");
        for (const key of Object.keys(config)) {
          if (patch[key] !== undefined) config[key] = patch[key];
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(config));
      } catch {
        res.writeHead(400);
        res.end("invalid json");
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(config));
    return;
  }

  const requestPath = normalizePath(url.pathname);
  const expectedPath = normalizePath(cli.path);
  const isFile = requestPath === expectedPath || requestPath.endsWith(".epub") || requestPath.endsWith(".pdf");
  const effective = getEffectiveConfig(url);

  if (method === "PROPFIND") {
    if (!isFile && requestPath !== normalizePath(cli.path).replace(/\/[^/]+$/, "")) {
      record({ method, path: requestPath, range: null, status: 404, bytesSent: 0 });
      res.writeHead(404);
      res.end();
      return;
    }
    record({ method, path: requestPath, range: null, status: 207, bytesSent: 0 });
    const xml = propfindXml(requestPath);
    res.writeHead(207, { "Content-Type": "application/xml", "Content-Length": Buffer.byteLength(xml) });
    res.end(xml);
    return;
  }

  if (method === "HEAD") {
    const range = parseRangeHeader(req.headers.range, content.length);
    if (effective.mode === "missing") {
      record({ method, path: requestPath, range: req.headers.range ?? null, status: 404, bytesSent: 0 });
      res.writeHead(404);
      res.end();
      return;
    }
    const supportsRange = effective.mode !== "ignore-range";
    const status = supportsRange && range ? 206 : 200;
    const headers = {
      "Content-Length": content.length,
      ETag: `"${effective.etag}"`,
      "Last-Modified": lastModified,
      ...(supportsRange ? { "Accept-Ranges": "bytes" } : {}),
    };
    if (status === 206 && range) {
      headers["Content-Range"] = `bytes ${range.start}-${range.end}/${content.length}`;
      headers["Content-Length"] = range.end - range.start + 1;
    }
    record({ method, path: requestPath, range: req.headers.range ?? null, status, bytesSent: 0 });
    res.writeHead(status, headers);
    res.end();
    return;
  }

  if (method !== "GET") {
    res.writeHead(405);
    res.end();
    return;
  }

  if (effective.mode === "missing") {
    record({ method, path: requestPath, range: req.headers.range ?? null, status: 404, bytesSent: 0 });
    res.writeHead(404);
    res.end();
    return;
  }
  if (effective.mode === "error") {
    record({
      method,
      path: requestPath,
      range: req.headers.range ?? null,
      status: effective.errorStatus,
      bytesSent: 0,
    });
    res.writeHead(effective.errorStatus);
    res.end();
    return;
  }

  const supportsRange = effective.mode !== "ignore-range";
  const range = supportsRange ? parseRangeHeader(req.headers.range, content.length) : null;
  const status = range ? 206 : 200;
  let body = content;

  if (req.headers.range && supportsRange && !range) {
    record({
      method,
      path: requestPath,
      range: req.headers.range,
      status: 416,
      bytesSent: 0,
    });
    res.writeHead(416, { "Content-Range": `bytes */${content.length}` });
    res.end();
    return;
  }

  const headers = {
    "Content-Type": "application/octet-stream",
    ETag: `"${effective.etag}"`,
    "Last-Modified": lastModified,
    ...(supportsRange ? { "Accept-Ranges": "bytes" } : {}),
  };

  if (range) {
    body = content.subarray(range.start, range.end + 1);
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${content.length}`;
    headers["Content-Length"] = body.length;
  } else {
    headers["Content-Length"] = content.length;
  }
  res.writeHead(status, headers);
  record({ method, path: requestPath, range: req.headers.range ?? null, status, bytesSent: 0 });

  const entry = requests[requests.length - 1];
  let sent = 0;
  const limit =
    effective.mode === "drop-after" && effective.dropAfter > 0 ? effective.dropAfter : body.length;

  const writeMore = () => {
    if (res.destroyed) return;
    if (sent >= limit || sent >= body.length) {
      entry.bytesSent = sent;
      if (sent < body.length) {
        // Simulate a connection drop mid-transfer.
        res.destroy();
      } else {
        res.end();
      }
      return;
    }
    const nextEnd = Math.min(body.length, limit, sent + Math.max(1, effective.chunkSize));
    const chunk = body.subarray(sent, nextEnd);
    sent = nextEnd;
    entry.bytesSent = sent;
    res.write(chunk);
    if (effective.chunkDelayMs > 0) {
      setTimeout(writeMore, effective.chunkDelayMs);
    } else {
      writeMore();
    }
  };
  writeMore();
});

server.listen(cli.port, "127.0.0.1", () => {
  console.log(
    `[mock-webdav] listening on http://127.0.0.1:${cli.port} path=${cli.path} fileSize=${content.length} mode=${config.mode} etag=${createHash("sha1").update(content).digest("hex").slice(0, 8)}`,
  );
});
