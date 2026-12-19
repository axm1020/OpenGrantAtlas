import { readFile, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

export async function serveStaticAsset({ req, res, url, requestId, publicRoot, send }) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, HEAD" });
  }
  const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const target = resolve(publicRoot, requested);
  if (target !== publicRoot && !target.startsWith(publicRoot + sep)) {
    return send(res, 404, { error: "not_found", requestId });
  }
  const actual = await realpath(target);
  if (actual !== publicRoot && !actual.startsWith(publicRoot + sep)) {
    return send(res, 404, { error: "not_found", requestId });
  }
  const body = await readFile(actual);
  res.writeHead(200, {
    "content-type": MIME_TYPES[extname(actual)] || "application/octet-stream",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "origin-agent-cluster": "?1",
    "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
  });
  return res.end(req.method === "HEAD" ? undefined : body);
}
