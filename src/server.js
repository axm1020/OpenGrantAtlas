import http from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { scoreOpportunity } from "./matching.js";
import { validateProject, validateOpportunity } from "./validation.js";
import { OpportunityStore } from "./store.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const publicRoot = await realpath(resolve(root, "public"));
const seedPath = resolve(root, "data/opportunities.json");
const dataPath = resolve(root, process.env.OPPORTUNITIES_DATA_FILE || "data/runtime/opportunities.json");
const store = new OpportunityStore(dataPath);
await store.init();
const seed = JSON.parse(await readFile(seedPath, "utf8"));
for (const item of seed) {
  const checked = validateOpportunity(item);
  if (checked.ok && !(await store.get(checked.value.id))) await store.upsert(checked.value);
}

const mime = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml" };
const buckets = new Map();
const WINDOW_MS = 60_000;
const LIMIT = 60;
const MAX_BUCKETS = 10_000;

function rateLimited(ip) {
  const now = Date.now();
  const entry = buckets.get(ip);
  if (!entry || now - entry.start >= WINDOW_MS) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const [key, value] of buckets) if (now - value.start >= WINDOW_MS) buckets.delete(key);
      if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
    }
    buckets.set(ip, { start: now, count: 1 }); return false;
  }
  entry.count += 1;
  return entry.count > LIMIT;
}
function send(res, status, payload, extra = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
    ...extra
  });
  res.end(JSON.stringify(payload));
}
async function readJson(req, maxBytes = 32_768) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) {
      const error = new Error("payload_too_large"); error.status = 413; throw error;
    }
  }
  try { return JSON.parse(body); }
  catch { const error = new Error("invalid_json"); error.status = 400; throw error; }
}

const server = http.createServer(async (req, res) => {
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  const ip = req.socket.remoteAddress || "unknown";
  if (rateLimited(ip)) return send(res, 429, { error: "rate_limit_exceeded", requestId }, { "retry-after": "60" });

  let url;
  try { url = new URL(req.url, "http://localhost"); }
  catch { return send(res, 400, { error: "invalid_url", requestId }); }

  try {
    if (url.pathname.startsWith("/api/")) {
      if (req.method === "GET" && url.pathname === "/api/health") {
        return send(res, 200, { status: "ok", service: "opengrant-atlas", version: "1.0.0", requestId });
      }
      if (req.method === "GET" && url.pathname === "/api/opportunities") {
        const items = await store.list();
        const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 120);
        const status = (url.searchParams.get("status") || "").trim().toLowerCase();
        const filtered = items.filter(x => {
          const matchesQuery = !q || [x.name, x.funder, ...(x.themes || [])].join(" ").toLowerCase().includes(q);
          const matchesStatus = !status || String(x.status || "").toLowerCase() === status;
          return matchesQuery && matchesStatus;
        });
        const parsedLimit = Number.parseInt(url.searchParams.get("limit") || "25", 10);
        const parsedOffset = Number.parseInt(url.searchParams.get("offset") || "0", 10);
        const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 25;
        const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
        return send(res, 200, { data: filtered.slice(offset, offset + limit), count: filtered.length, limit, offset, hasMore: offset + limit < filtered.length, requestId });
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/opportunities/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/opportunities/".length));
        const item = await store.get(id);
        return item ? send(res, 200, { data: item, requestId }) : send(res, 404, { error: "not_found", requestId });
      }
      if (req.method === "POST" && url.pathname === "/api/match") {
        if (!req.headers["content-type"]?.includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
        const parsed = validateProject(await readJson(req));
        if (!parsed.ok) return send(res, 422, { error: "validation_failed", details: parsed.errors, requestId });
        const items = await store.list();
        const rows = items.map(opportunity => ({ opportunity, match: scoreOpportunity(parsed.value, opportunity) }))
          .sort((a, b) => b.match.score - a.match.score);
        return send(res, 200, { data: rows, count: rows.length, requestId });
      }
      if (req.method === "POST" && url.pathname === "/api/opportunities") {
        return send(res, 403, { error: "maintainer_authentication_required", requestId });
      }
      return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
    }

    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, HEAD" });
    const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const target = resolve(publicRoot, requested);
    if (target !== publicRoot && !target.startsWith(publicRoot + sep)) return send(res, 404, { error: "not_found", requestId });
    const actual = await realpath(target);
    if (actual !== publicRoot && !actual.startsWith(publicRoot + sep)) return send(res, 404, { error: "not_found", requestId });
    const body = await readFile(actual);
    res.writeHead(200, {
      "content-type": mime[extname(actual)] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
    });
    return res.end(req.method === "HEAD" ? undefined : body);
  } catch (error) {
    if (error.status) return send(res, error.status, { error: error.message, requestId });
    process.stderr.write(JSON.stringify({ level: "error", requestId, message: error.message }) + "\n");
    return send(res, 500, { error: "internal_error", requestId });
  }
});

const port = Number(process.env.PORT || 4173);
server.listen(port, "0.0.0.0", () => process.stdout.write(`OpenGrant Atlas listening on ${port}\n`));
