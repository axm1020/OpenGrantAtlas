import http from "node:http";
import { Pool } from "pg";
import { readFile, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import { scoreOpportunity } from "./matching.js";
import { assessGrantCompliance } from "./compliance-engine.js";
import { validateProject, validateOpportunity } from "./validation.js";
import { OpportunityStore } from "./store.js";
import { queryOpportunities } from "./query.js";
import { createPostgresPool, PostgresStore } from "./postgres-store.js";
import { createOidcVerifier, authenticateBearer } from "./oidc.js";
import { listSourceReviewQueue, countSourceReviewQueue, decideSourceReview } from "./review-queue.js";
import { listSourceReviewHistory } from "./source-review-history.js";
import { getSourceReviewSummary } from "./source-review-summary.js";
import { getSourceReviewSnapshot } from "./source-review-snapshot.js";
import { parseSourceReviewerSubjects, isSourceReviewer } from "./source-review-auth.js";
import { parseTrustedProxyIps, resolveClientIp } from "./client-ip.js";
import { createFixedWindowRateLimiter } from "./rate-limit.js";
import { validateNeedSubmission, assessNeedReadiness } from "./need-intelligence.js";
import { listNeedEvidenceReviewQueue, decideNeedEvidence } from "./need-evidence-review.js";
import { listOpportunitySignalReviewQueue, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewHistory } from "./signal-review.js";
import { listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview } from "./partner-review.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const publicRoot = await realpath(resolve(root, "public"));
const seedPath = resolve(root, "data/opportunities.json");
const dataPath = resolve(root, process.env.OPPORTUNITIES_DATA_FILE || "data/runtime/opportunities.json");
const store = new OpportunityStore(dataPath);
const storageDriver = process.env.STORAGE_DRIVER || "json";
if (!["json", "postgres"].includes(storageDriver)) throw new Error("STORAGE_DRIVER must be json or postgres");
const postgresStore = storageDriver === "postgres" ? new PostgresStore(createPostgresPool()) : null;
const sourceReviewPool = storageDriver === "postgres" && process.env.DATABASE_REVIEW_URL
  ? new Pool({
      connectionString: process.env.DATABASE_REVIEW_URL,
      max: 3,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
      application_name: "opengrant-atlas-curator-api"
    })
  : null;
const verifyAccessToken = postgresStore ? createOidcVerifier() : null;
const sourceReviewerSubjects = parseSourceReviewerSubjects(process.env.SOURCE_REVIEWER_SUBJECTS);
const trustedProxyIps = parseTrustedProxyIps(process.env.TRUSTED_PROXY_IPS);
if (storageDriver === "json") {
  await store.init();
  const seed = JSON.parse(await readFile(seedPath, "utf8"));
  for (const item of seed) {
    const checked = validateOpportunity(item);
    if (checked.ok && !(await store.get(checked.value.id))) await store.upsert(checked.value);
  }
}

async function listCatalogue() {
  return storageDriver === "postgres"
    ? postgresStore.listAllOpportunities()
    : store.list();
}

function queryInteger(value, fallback, min, max) {
  if (value === null || !/^-?\d+$/.test(value.trim())) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

const mime = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml" };
// API traffic has a deliberately separate budget from static assets so a page
// loading its JS/CSS/images cannot consume the caller's API allowance.
const apiRateLimiter = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 60, maxBuckets: 10_000 });
const staticRateLimiter = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 300, maxBuckets: 10_000 });
function send(res, status, payload, extra = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "origin-agent-cluster": "?1",
    "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
    ...extra
  });
  res.end(JSON.stringify(payload));
}
async function readJson(req, maxBytes = 32_768) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("payload_too_large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    return JSON.parse(body);
  } catch {
    const error = new Error("invalid_json");
    error.status = 400;
    throw error;
  }
}

const server = http.createServer(async (req, res) => {
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  const ip = resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], trustedProxyIps);
  const isApiRequest = typeof req.url === "string" && req.url.startsWith("/api/");
  const retryAfter = (isApiRequest ? apiRateLimiter : staticRateLimiter).consume(ip);
  if (retryAfter) return send(res, 429, { error: "rate_limit_exceeded", requestId }, { "retry-after": String(retryAfter) });

  let url;
  try { url = new URL(req.url, "http://localhost"); }
  catch { return send(res, 400, { error: "invalid_url", requestId }); }

  try {
    if (url.pathname.startsWith("/api/")) {
      if (req.method === "GET" && url.pathname === "/api/health") {
        return send(res, 200, { status: "ok", service: "opengrant-atlas", version: "1.0.0", requestId });
      }
      if (req.method === "GET" && url.pathname === "/api/ready") {
        if (postgresStore) {
          let roleCheck;
          try {
            roleCheck = await postgresStore.pool.query(
            `SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls,
                    EXISTS (
                      SELECT 1 FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'public'
                        AND c.relname IN ('organizations','organization_memberships','projects','project_evidence','match_runs','audit_events')
                        AND pg_get_userbyid(c.relowner) = current_user
                    ) AS owns_protected_table
               FROM pg_roles r WHERE r.rolname = current_user`
            );
          } catch {
            return send(res, 503, { status: "not_ready", reason: "database_unavailable", requestId });
          }
          const role = roleCheck.rows[0];
          if (!role || role.rolsuper || role.rolbypassrls || role.owns_protected_table) {
            return send(res, 503, { status: "not_ready", reason: "unsafe_database_runtime_role", requestId });
          }
        }
        return send(res, 200, { status: "ready", storage: storageDriver, requestId });
      }
      if (url.pathname === "/api/source-reviews" || url.pathname.startsWith("/api/source-reviews/") || url.pathname === "/api/signal-review-queue" || url.pathname.startsWith("/api/signal-candidates/") || url.pathname === "/api/partner-review-queue" || url.pathname.startsWith("/api/partner-profiles/")) {
        if (!postgresStore || !sourceReviewPool || !verifyAccessToken) {
          return send(res, 503, { error: "source_review_storage_not_configured", requestId });
        }
        if (sourceReviewerSubjects.size === 0) {
          return send(res, 503, { error: "source_review_access_not_configured", requestId });
        }
        const principal = await authenticateBearer(req.headers.authorization, verifyAccessToken);
        if (!principal) {
          return send(res, 401, { error: "authentication_required", requestId },
            { "www-authenticate": 'Bearer realm="opengrant-atlas"' });
        }
        if (!isSourceReviewer(principal.subject, sourceReviewerSubjects)) {
          return send(res, 403, { error: "source_reviewer_access_denied", requestId });
        }
        if (req.method === "GET" && url.pathname === "/api/partner-review-queue") {
          const page = await listPartnerProfileReviewQueue(sourceReviewPool, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        const partnerHistoryMatch = url.pathname.match(new RegExp("^/api/partner-profiles/([0-9a-f-]{36})/verification-history$", "i"));
        if (req.method === "GET" && partnerHistoryMatch) {
          const history = await listPartnerProfileVerificationHistory(sourceReviewPool, partnerHistoryMatch[1], {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...history, requestId });
        }
        const partnerReviewMatch = url.pathname.match(new RegExp("^/api/partner-profiles/([0-9a-f-]{36})/review$", "i"));
        if (req.method === "POST" && partnerReviewMatch) {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
            return send(res, 415, { error: "application_json_required", requestId });
          }
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["verified", "rejected", "revoked"].includes(body.decision)
            || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000
            || typeof body.expectedProfileFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedProfileFingerprint)) {
            return send(res, 422, { error: "invalid_partner_profile_review", requestId });
          }
          const result = await decidePartnerProfileReview(sourceReviewPool, {
            organizationId: partnerReviewMatch[1], reviewer: principal.subject,
            decision: body.decision, note: body.note,
            expectedProfileFingerprint: body.expectedProfileFingerprint,
            idempotencyKey, requestId
          });
          return send(res, 200, { data: result, requestId });
        }
        if (req.method === "GET" && url.pathname === "/api/source-reviews/summary") {
          const summary = await getSourceReviewSummary(sourceReviewPool);
          return send(res, 200, { data: summary, requestId });
        }
        const snapshotParts = url.pathname.split("/").filter(Boolean);
        if (req.method === "GET" && snapshotParts.length === 5 &&
            snapshotParts[0] === "api" && snapshotParts[1] === "source-reviews" && snapshotParts[3] === "snapshots") {
          const opportunityId = decodeURIComponent(snapshotParts[2]);
          const snapshotId = decodeURIComponent(snapshotParts[4]);
          const snapshot = await getSourceReviewSnapshot(sourceReviewPool, opportunityId, snapshotId);
          return send(res, 200, { data: snapshot, requestId });
        }
        const historyParts = url.pathname.split("/").filter(Boolean);
        if (req.method === "GET" && historyParts.length === 4 &&
            historyParts[0] === "api" && historyParts[1] === "source-reviews" && historyParts[3] === "history") {
          const opportunityId = decodeURIComponent(historyParts[2]);
          const limit = queryInteger(url.searchParams.get("limit"), 50, 1, 100);
          const offset = queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
          const history = await listSourceReviewHistory(sourceReviewPool, opportunityId, { limit, offset });
          return send(res, 200, { ...history, requestId });
        }
        if (req.method === "GET" && url.pathname === "/api/source-reviews") {
          const limit = queryInteger(url.searchParams.get("limit"), 50, 1, 100);
          const offset = queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
          const filters = {
            reason: url.searchParams.get("reason") || undefined,
            sourceHealth: url.searchParams.get("sourceHealth") || undefined,
            verification: url.searchParams.get("verification") || undefined,
            q: url.searchParams.get("q") || undefined
          };
          try {
            const [data, count] = await Promise.all([
              listSourceReviewQueue(sourceReviewPool, { limit, offset, ...filters }),
              countSourceReviewQueue(sourceReviewPool, filters)
            ]);
            return send(res, 200, { data, count, limit, offset, hasMore: offset + data.length < count, filters, requestId });
          } catch (error) {
            if (error instanceof TypeError) return send(res, 400, { error: "invalid_source_review_filter", requestId });
            throw error;
          }
        }
        if (req.method === "GET" && url.pathname === "/api/signal-review-queue") {
          const field = url.searchParams.get("field");
          try {
            const page = await listOpportunitySignalReviewQueue(sourceReviewPool, {
              limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
              offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
              field: field || null
            });
            return send(res, 200, { ...page, requestId });
          } catch (error) {
            if (error instanceof TypeError) return send(res, 400, { error: "invalid_signal_review_filter", requestId });
            throw error;
          }
        }
        const signalHistoryMatch = url.pathname.match(/^\/api\/signal-candidates\/([0-9a-f-]{36})\/history$/i);
        if (req.method === "GET" && signalHistoryMatch) {
          try {
            const history = await listOpportunitySignalReviewHistory(sourceReviewPool, signalHistoryMatch[1], {
              limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
              offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
            });
            return send(res, 200, { ...history, requestId });
          } catch (error) {
            if (error instanceof TypeError) return send(res, 400, { error: "invalid_signal_candidate_id", requestId });
            throw error;
          }
        }
        const signalReviewMatch = url.pathname.match(/^\/api\/signal-candidates\/([0-9a-f-]{36})\/review$/i);
        if (req.method === "POST" && signalReviewMatch) {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
            return send(res, 415, { error: "application_json_required", requestId });
          }
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["verified", "disputed", "rejected"].includes(body.decision)
            || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000) {
            return send(res, 422, { error: "invalid_signal_review", requestId });
          }
          try {
            const result = await decideOpportunitySignal(sourceReviewPool, {
              candidateId: signalReviewMatch[1],
              reviewer: principal.subject,
              decision: body.decision,
              normalizedValue: body.normalizedValue,
              note: body.note,
              idempotencyKey
            });
            return send(res, 200, { data: result, requestId });
          } catch (error) {
            if (error instanceof TypeError) return send(res, 422, { error: "invalid_signal_normalization", requestId });
            throw error;
          }
        }
        const reviewParts = url.pathname.split("/").filter(Boolean);
        if (req.method === "POST" && reviewParts.length === 4 &&
            reviewParts[0] === "api" && reviewParts[1] === "source-reviews" && reviewParts[3] === "decision") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
            return send(res, 415, { error: "application_json_required", requestId });
          }
          const opportunityId = decodeURIComponent(reviewParts[2]);
          const body = await readJson(req, 8_192);
          if (typeof body.expectedSnapshotId !== "string") {
            return send(res, 400, { error: "expected_source_snapshot_required", requestId });
          }
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string") {
            return send(res, 400, { error: "idempotency_key_required", requestId });
          }
          const result = await decideSourceReview(sourceReviewPool, {
            opportunityId,
            reviewer: principal.subject,
            decision: body.decision,
            notes: body.notes,
            expectedSnapshotId: body.expectedSnapshotId,
            idempotencyKey
          });
          return send(res, 200, { data: result, requestId });
        }
        return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
      }
      if (req.method === "GET" && url.pathname === "/api/opportunities") {
        if (storageDriver === "postgres") {
          const page = await postgresStore.listOpportunities({
            query: url.searchParams.get("q") || "",
            status: url.searchParams.get("status") || "",
            verification: url.searchParams.get("verification") || "",
            sourceHealth: url.searchParams.get("sourceHealth") || "",
            applicantType: url.searchParams.get("applicantType") || "",
            deadlineFrom: url.searchParams.get("deadlineFrom"),
            deadlineTo: url.searchParams.get("deadlineTo"),
            sort: url.searchParams.get("sort") || "deadline_asc",
            limit: queryInteger(url.searchParams.get("limit"), 25, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        const items = await store.list();
        return send(res, 200, { ...queryOpportunities(items, url.searchParams), requestId });
      }
      const opportunitySignalsMatch = url.pathname.match(/^\/api\/opportunities\/([^/]+)\/signals$/);
       if (req.method === "GET" && opportunitySignalsMatch) {
         if (!postgresStore) return send(res, 503, { error: "signal_storage_not_configured", requestId });
         const signals = await listOpportunitySignals(postgresStore.pool, decodeURIComponent(opportunitySignalsMatch[1]));
         return send(res, 200, { ...signals, requestId });
       }
       if (req.method === "GET" && url.pathname.startsWith("/api/opportunities/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/opportunities/".length));
        const item = storageDriver === "postgres"
          ? await postgresStore.getOpportunity(id)
          : await store.get(id);
        return item ? send(res, 200, { data: item, requestId }) : send(res, 404, { error: "not_found", requestId });
      }
      if (req.method === "POST" && url.pathname === "/api/compliance/assess") {
        if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
          return send(res, 415, { error: "application_json_required", requestId });
        }
        const assessment = assessGrantCompliance(await readJson(req, 16_384));
        if (!assessment.ok) return send(res, 422, { error: "validation_failed", details: assessment.errors, requestId });
        return send(res, 200, { data: assessment, requestId });
      }
      if (url.pathname === "/api/need-evidence/review-queue" || /^\/api\/need-evidence\/[0-9a-f-]{36}\/review$/i.test(url.pathname)) {
        if (!sourceReviewPool) return send(res, 503, { error: "curator_storage_not_configured", requestId });
        const principal = await authenticateBearer(req.headers.authorization, verifyAccessToken);
        if (!principal) return send(res, 401, { error: "authentication_required", requestId }, { "www-authenticate": 'Bearer realm="opengrant-atlas"' });
        if (!isSourceReviewer(principal.subject, sourceReviewerSubjects)) return send(res, 403, { error: "source_reviewer_access_required", requestId });
        if (url.pathname === "/api/need-evidence/review-queue" && req.method === "GET") {
          const page = await listNeedEvidenceReviewQueue(sourceReviewPool, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        const reviewMatch = url.pathname.match(/^\/api\/need-evidence\/([0-9a-f-]{36})\/review$/i);
        if (reviewMatch && req.method === "PATCH") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["verified","disputed","rejected"].includes(body.decision)
            || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000) {
            return send(res, 422, { error: "invalid_need_evidence_review", requestId });
          }
          const data = await decideNeedEvidence(sourceReviewPool, {
            evidenceId: reviewMatch[1], reviewer: principal.subject,
            decision: body.decision, note: body.note, idempotencyKey
          });
          return send(res, 200, { data, requestId });
        }
        return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, PATCH" });
      }
      if (req.method === "POST" && url.pathname === "/api/match") {
        if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
        const parsed = validateProject(await readJson(req));
        if (!parsed.ok) return send(res, 422, { error: "validation_failed", details: parsed.errors, requestId });
        const items = await listCatalogue();
        const rows = items.map(opportunity => ({ opportunity, match: scoreOpportunity(parsed.value, opportunity) }))
          .sort((a, b) => b.match.score - a.match.score);
        return send(res, 200, { data: rows, count: rows.length, requestId });
      }
      if (req.method === "POST" && url.pathname === "/api/opportunities") {
        return send(res, 403, { error: "maintainer_authentication_required", requestId });
      }
      if (url.pathname === "/api/projects" || url.pathname.startsWith("/api/projects/") || url.pathname === "/api/audit" || url.pathname === "/api/audit/verify" || url.pathname === "/api/compliance/assessments" || url.pathname.startsWith("/api/compliance/assessments/") || url.pathname === "/api/compliance/summary" || url.pathname === "/api/needs" || url.pathname.startsWith("/api/needs/") || url.pathname === "/api/opportunity-candidates" || /^\/api\/opportunity-candidates\/[0-9a-f-]{36}\/(?:approvals|partner-invitations|revisions|scope-proposals|source-amendments)$/i.test(url.pathname) || /^\/api\/opportunity-candidates\/[0-9a-f-]{36}\/source-amendments\/[0-9a-f-]{36}\/approvals$/i.test(url.pathname) || url.pathname === "/api/partner-invitations" || /^\/api\/partner-invitations\/[0-9a-f-]{36}\/(?:respond|confirm|withdraw|scope-proposals)$/i.test(url.pathname) || /^\/api\/partner-invitations\/[0-9a-f-]{36}\/scope-agreement$/i.test(url.pathname) || /^\/api\/scope-agreements\/[0-9a-f-]{36}\/(?:approve-originator|approve-partner|revoke)$/i.test(url.pathname) || url.pathname === "/api/funder-engagements" || /^\/api\/funder-engagements\/[0-9a-f-]{36}\/(?:withdraw-interest|request-due-diligence|submit-due-diligence|issue-indicative-terms|close)$/i.test(url.pathname) || url.pathname === "/api/funding-commitments" || /^\/api\/funding-commitments\/[0-9a-f-]{36}\/(?:accept|confirm-agreement|cancel|disbursements)$/i.test(url.pathname) || /^\/api\/funding-disbursements\/[0-9a-f-]{36}\/(?:paid|reverse|cancel)$/i.test(url.pathname) || url.pathname === "/api/coalition-execution-workspaces" || /^\/api\/coalition-execution-workspaces\/[0-9a-f-]{36}\/(?:milestones|evidence|outcomes|evaluator-authorizations|independent-verifications)$/i.test(url.pathname) || /^\/api\/coalition-execution-milestones\/[0-9a-f-]{36}\/(?:start|block|submit|accept|reject|reopen|cancel)$/i.test(url.pathname) || /^\/api\/coalition-execution-evidence\/[0-9a-f-]{36}\/review$/i.test(url.pathname) || /^\/api\/partner-scope-proposals\/[0-9a-f-]{36}\/(?:counter|accept|decline|withdraw)$/i.test(url.pathname) || url.pathname === "/api/shared-needs" || url.pathname === "/api/network/insights" || url.pathname === "/api/consortium-invitations" || url.pathname.startsWith("/api/consortium-invitations/") || url.pathname === "/api/partner-profile" || url.pathname === "/api/partner-capacity" || /^\/api\/partner-capacity\/[0-9a-f-]{36}\/withdraw$/i.test(url.pathname) || url.pathname === "/api/partner-profile/verification-history" || url.pathname === "/api/partners/discoverable" || url.pathname === "/api/partner-conflicts" || url.pathname.startsWith("/api/compliance/evidence/") || /\/api\/compliance\/assessments\/[^/]+\/tasks\/[^/]+\/evidence$/.test(url.pathname)) {
        if (!postgresStore) return send(res, 503, { error: "tenant_storage_not_configured", requestId });
        const principal = await authenticateBearer(req.headers.authorization, verifyAccessToken);
        if (!principal) return send(res, 401, { error: "authentication_required", requestId }, { "www-authenticate": 'Bearer realm="opengrant-atlas"' });
        const organizationId = req.headers["x-organization-id"];
        if (typeof organizationId !== "string") return send(res, 400, { error: "organization_context_required", requestId });

        if (url.pathname === "/api/partner-capacity" && req.method === "GET") {
          const data = await postgresStore.listPartnerCapacity(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
            includeHistory: url.searchParams.get("history") === "true"
          });
          return send(res, 200, { ...data, requestId });
        }
        if (url.pathname === "/api/partner-capacity" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          const start = typeof body?.windowStart === "string" ? Date.parse(body.windowStart) : NaN;
          const end = typeof body?.windowEnd === "string" ? Date.parse(body.windowEnd) : NaN;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.capability !== "string" || body.capability.trim().length < 2 || body.capability.length > 100
            || typeof body.sector !== "string" || body.sector.trim().length < 2 || body.sector.length > 80
            || typeof body.geography !== "string" || !(body.geography.toUpperCase() === "GLOBAL" || /^[A-Za-z]{2}$/.test(body.geography))
            || typeof body.capacityQuantity !== "number" || !Number.isFinite(body.capacityQuantity) || body.capacityQuantity <= 0 || body.capacityQuantity > 1_000_000_000
            || typeof body.capacityUnit !== "string" || !body.capacityUnit.trim() || body.capacityUnit.length > 40
            || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 366 * 24 * 60 * 60 * 1000
            || typeof body.shareWithNetwork !== "boolean") {
            return send(res, 422, { error: "invalid_partner_capacity_declaration", requestId });
          }
          const data = await postgresStore.declarePartnerCapacity(principal.subject, organizationId, {
            capability: body.capability.trim(), sector: body.sector.trim(),
            geography: body.geography.toUpperCase(), capacityQuantity: body.capacityQuantity,
            capacityUnit: body.capacityUnit.trim(), windowStart: new Date(start).toISOString(),
            windowEnd: new Date(end).toISOString(), shareWithNetwork: body.shareWithNetwork
          }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const capacityWithdraw = url.pathname.match(new RegExp("^/api/partner-capacity/([0-9a-f-]{36})/withdraw$", "i"));
        if (capacityWithdraw && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 2_048);
          if (!body || typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 500) {
            return send(res, 422, { error: "invalid_partner_capacity_withdrawal", requestId });
          }
          const data = await postgresStore.withdrawPartnerCapacity(principal.subject, organizationId,
            capacityWithdraw[1], body.reason, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/partner-profile/verification-history" && req.method === "GET") {
          const data = await postgresStore.listPartnerProfileVerificationHistory(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/partner-profile" && req.method === "GET") {
          const data = await postgresStore.getPartnerProfile(principal.subject, organizationId);
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/partner-profile" && req.method === "PUT") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const body = await readJson(req, 16_384);
          const validList = (value, maxItems, maxLength) => Array.isArray(value)
            && value.length <= maxItems && value.every(item => typeof item === "string"
              && item.trim().length > 0 && item.length <= maxLength)
            && new Set(value.map(item => item.trim().toLowerCase())).size === value.length;
          const evidence = body?.evidence;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.publicName !== "string" || !body.publicName.trim() || body.publicName.length > 160
            || (body.legalName !== undefined && body.legalName !== null && (typeof body.legalName !== "string" || body.legalName.trim().length < 1 || body.legalName.length > 200))
            || (body.websiteUrl !== undefined && body.websiteUrl !== null && (typeof body.websiteUrl !== "string" || body.websiteUrl.length > 2048 || !/^https:\/\//i.test(body.websiteUrl)))
            || !validList(body.sectors, 50, 80) || !validList(body.geographies, 100, 80)
            || !validList(body.capabilities, 100, 100)
            || !["private", "discoverable"].includes(body.networkVisibility)
            || !Array.isArray(evidence) || evidence.length > 50
            || evidence.some(item => !item || typeof item !== "object" || Array.isArray(item)
              || typeof item.title !== "string" || item.title.trim().length < 1 || item.title.length > 160
              || typeof item.sourceUrl !== "string" || item.sourceUrl.length > 2048 || !/^https:\/\//i.test(item.sourceUrl)
              || typeof item.contentHash !== "string" || !/^[a-f0-9]{64}$/i.test(item.contentHash)
              || !["official", "research", "first_party"].includes(item.sourceType))) {
            return send(res, 422, { error: "invalid_partner_profile", requestId });
          }
          const data = await postgresStore.upsertPartnerProfile(principal.subject, organizationId, {
            publicName: body.publicName.trim(), legalName: body.legalName?.trim() || null,
            websiteUrl: body.websiteUrl?.trim() || null, sectors: body.sectors.map(v => v.trim()),
            geographies: body.geographies.map(v => v.trim().toUpperCase()),
            capabilities: body.capabilities.map(v => v.trim()),
            networkVisibility: body.networkVisibility, evidence
          }, requestId);
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/partners/discoverable" && req.method === "GET") {
          const boundedFilter = (key, max) => {
            const value = url.searchParams.get(key) || "";
            return value.length <= max ? value.trim() : null;
          };
          const sector = boundedFilter("sector", 80);
          const geography = boundedFilter("geography", 80);
          const capability = boundedFilter("capability", 100);
          if (sector === null || geography === null || capability === null) return send(res, 400, { error: "invalid_partner_filter", requestId });
          const data = await postgresStore.listDiscoverablePartnerProfiles(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
            sector, geography: geography.toUpperCase(), capability
          });
          return send(res, 200, { ...data, requestId });
        }
        if (url.pathname === "/api/partner-conflicts" && req.method === "GET") {
          const counterpartyOrganizationId = url.searchParams.get("counterpartyOrganizationId") || null;
          const data = await postgresStore.listPartnerConflictDisclosures(principal.subject, organizationId, {
            counterpartyOrganizationId,
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/partner-conflicts" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.counterpartyOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.counterpartyOrganizationId)
            || !["financial_interest", "ownership_or_control", "family_or_personal", "employment_or_governance", "prior_contract", "competitive_interest", "other"].includes(body.conflictType)
            || typeof body.relationshipDescription !== "string" || body.relationshipDescription.trim().length < 20 || body.relationshipDescription.length > 2000
            || !["declared", "mitigated", "recused", "cleared"].includes(body.disposition)
            || (body.validUntil !== undefined && body.validUntil !== null && (typeof body.validUntil !== "string" || !Number.isFinite(Date.parse(body.validUntil))))) {
            return send(res, 422, { error: "invalid_partner_conflict_disclosure", requestId });
          }
          const data = await postgresStore.createPartnerConflictDisclosure(principal.subject, organizationId, {
            counterpartyOrganizationId: body.counterpartyOrganizationId,
            conflictType: body.conflictType, relationshipDescription: body.relationshipDescription.trim(),
            disposition: body.disposition, validUntil: body.validUntil || null
          }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/network/insights" && req.method === "GET") {
          const data = await postgresStore.listPublicNetworkInsights(principal.subject, organizationId);
          return send(res, 200, { ...data, requestId });
        }
        if (url.pathname === "/api/shared-needs" && req.method === "GET") {
          const page = await postgresStore.listSharedNeeds(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        const deliveryPartnerMatches = url.pathname.match(/^\/api\/needs\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/delivery-partners$/i);
        if (deliveryPartnerMatches && req.method === "GET") {
          const data = await postgresStore.matchDeliveryPartnersForNeed(
            principal.subject, organizationId, deliveryPartnerMatches[1], {
              limit: queryInteger(url.searchParams.get("limit"), 20, 1, 50)
            }
          );
          return send(res, 200, { data, requestId });
        }
        const consortiumInviteCollection = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/consortium-invitations$/i);
        const consortiumInviteRevoke = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/consortium-invitations\/([0-9a-f-]{36})\/revoke$/i);
        const consortiumInviteResponse = url.pathname.match(/^\/api\/consortium-invitations\/([0-9a-f-]{36})\/(accept|decline)$/i);
        if (url.pathname === "/api/consortium-invitations" && req.method === "GET") {
          const data = await postgresStore.listIncomingNeedConsortiumInvitations(principal.subject, organizationId, { limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100), offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000) });
          return send(res, 200, { data, requestId });
        }
        if (consortiumInviteCollection && req.method === "GET") {
          const data = await postgresStore.listNeedConsortiumInvitations(principal.subject, organizationId, consortiumInviteCollection[1], { limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100), offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000) });
          return send(res, 200, { data, requestId });
        }
        if (consortiumInviteCollection && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 4_096);
          const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.consentEventId !== "string" || !uuidPattern.test(body.consentEventId)
            || typeof body.recipientOrganizationId !== "string" || !uuidPattern.test(body.recipientOrganizationId)) {
            return send(res, 422, { error: "invalid_consortium_invitation", requestId });
          }
          const data = await postgresStore.inviteNeedConsortiumPartner(
            principal.subject, organizationId, consortiumInviteCollection[1],
            body.consentEventId, body.recipientOrganizationId, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (consortiumInviteResponse && req.method === "POST") {
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const data = await postgresStore.respondToNeedConsortiumInvitation(
            principal.subject, organizationId, consortiumInviteResponse[1],
            consortiumInviteResponse[2].toLowerCase() === "accept" ? "accepted" : "declined",
            idempotencyKey, requestId
          );
          return send(res, 200, { data, requestId });
        }
        if (consortiumInviteRevoke && req.method === "POST") {
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const data = await postgresStore.revokeNeedConsortiumInvitation(
            principal.subject, organizationId, consortiumInviteRevoke[1],
            consortiumInviteRevoke[2], idempotencyKey, requestId
          );
          return send(res, 200, { data, requestId });
        }
        const consentCollection = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/sharing-consents$/i);
        const consentRevocation = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/sharing-consents\/(consortium|public)\/revoke$/i);
        if (consentCollection && req.method === "GET") {
          const data = await postgresStore.listNeedSharingConsents(principal.subject, organizationId, consentCollection[1]);
          return send(res, 200, { data, requestId });
        }
        if (consentCollection && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["consortium", "public"].includes(body.sharingScope)
            || typeof body.purpose !== "string" || body.purpose.trim().length < 20 || body.purpose.length > 1000
            || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))
            || (body.sharingScope === "consortium" && !Array.isArray(body.audienceOrganizationIds))
            || (body.sharingScope === "public" && body.audienceOrganizationIds !== undefined
              && (!Array.isArray(body.audienceOrganizationIds) || body.audienceOrganizationIds.length !== 0))) {
            return send(res, 422, { error: "invalid_need_sharing_consent", requestId });
          }
          const data = await postgresStore.grantNeedSharingConsent(
            principal.subject, organizationId, consentCollection[1], body, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (consentRevocation && req.method === "POST") {
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const data = await postgresStore.revokeNeedSharingConsent(
            principal.subject, organizationId, consentRevocation[1], consentRevocation[2].toLowerCase(), idempotencyKey, requestId
          );
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/opportunity-candidates" && req.method === "GET") {
          const page = await postgresStore.listFundingProgramConcepts(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        if (url.pathname === "/api/opportunity-candidates" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 64_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.title !== "string" || body.title.trim().length < 8 || body.title.length > 240
            || !body.concept || typeof body.concept !== "object" || Array.isArray(body.concept)
            || !Array.isArray(body.sourceNeedIds) || body.sourceNeedIds.length < 2 || body.sourceNeedIds.length > 30
            || body.sourceNeedIds.some(id => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
            return send(res, 422, { error: "invalid_opportunity_candidate", requestId });
          }
          const data = await postgresStore.createFundingProgramConcept(principal.subject, organizationId, {
            title: body.title.trim(), concept: body.concept, sourceNeedIds: body.sourceNeedIds
          }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidateSourceAmendment = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/source-amendments$/i);
        if (candidateSourceAmendment && req.method === "GET") {
          const page = await postgresStore.listFundingProgramConceptSourceAmendments(
            principal.subject, organizationId, candidateSourceAmendment[1], {
              limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100)
            }
          );
          return send(res, 200, { ...page, requestId });
        }
        if (candidateSourceAmendment && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 16_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
            || typeof body.baseSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.baseSnapshotSha256)
            || !Array.isArray(body.sourceNeedIds) || body.sourceNeedIds.length < 2 || body.sourceNeedIds.length > 30
            || body.sourceNeedIds.some(id => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
            || new Set(body.sourceNeedIds.map(id => id.toLowerCase())).size !== body.sourceNeedIds.length
            || typeof body.reason !== "string" || body.reason.trim().length < 20 || body.reason.length > 2000) {
            return send(res, 422, { error: "invalid_opportunity_candidate_source_amendment", requestId });
          }
          const data = await postgresStore.createFundingProgramConceptSourceAmendment(
            principal.subject, organizationId, candidateSourceAmendment[1], {
              expectedVersion: body.expectedVersion,
              baseSnapshotSha256: body.baseSnapshotSha256,
              sourceNeedIds: body.sourceNeedIds,
              reason: body.reason
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidateSourceAmendmentApproval = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/source-amendments\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/approvals$/i);
        if (candidateSourceAmendmentApproval && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotSha256)
            || !["approved", "rejected", "revoked"].includes(body.action)) {
            return send(res, 422, { error: "invalid_opportunity_candidate_source_amendment_decision", requestId });
          }
          const data = await postgresStore.recordFundingProgramConceptSourceAmendmentDecision(
            principal.subject, organizationId, candidateSourceAmendmentApproval[1],
            candidateSourceAmendmentApproval[2], {
              snapshotSha256: body.snapshotSha256, action: body.action
            }, idempotencyKey, requestId
          );
          if (data.amendment_status === "superseded") return send(res, 409, { data, error: "candidate_source_amendment_superseded", requestId });
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidateRevision = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/revisions$/i);
        if (candidateRevision && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 64_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
            || typeof body.title !== "string" || body.title.trim().length < 8 || body.title.length > 240
            || !body.concept || typeof body.concept !== "object" || Array.isArray(body.concept)
            || Buffer.byteLength(JSON.stringify(body.concept), "utf8") > 50_000) {
            return send(res, 422, { error: "invalid_opportunity_candidate_revision", requestId });
          }
          const data = await postgresStore.reviseFundingProgramConcept(
            principal.subject, organizationId, candidateRevision[1], {
              expectedVersion: body.expectedVersion, title: body.title.trim(), concept: body.concept
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidateApproval = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/approvals$/i);
        if (candidateApproval && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.candidateOwnerOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.candidateOwnerOrganizationId)
            || typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1
            || typeof body.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotSha256)
            || !["approved", "revoked"].includes(body.action)) {
            return send(res, 422, { error: "invalid_opportunity_candidate_approval", requestId });
          }
          const data = await postgresStore.recordFundingProgramConceptApproval(principal.subject, organizationId, {
            candidateOwnerOrganizationId: body.candidateOwnerOrganizationId,
            conceptId: candidateApproval[1], version: body.version,
            snapshotSha256: body.snapshotSha256, action: body.action
          }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidateScopeProposal = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/scope-proposals$/i);
        if (candidateScopeProposal && req.method === "GET") {
          const page = await postgresStore.listOpportunityPartnerScopeProposals(
            principal.subject, organizationId, candidateScopeProposal[1]
          );
          return send(res, 200, { ...page, requestId });
        }
        if (candidateScopeProposal && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 32_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !body.scopeSnapshot || typeof body.scopeSnapshot !== "object" || Array.isArray(body.scopeSnapshot)
            || Buffer.byteLength(JSON.stringify(body.scopeSnapshot), "utf8") > 20_000
            || typeof body.rationale !== "string" || body.rationale.trim().length < 20 || body.rationale.length > 2_000
            || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))) {
            return send(res, 422, { error: "invalid_partner_scope_proposal", requestId });
          }
          const data = await postgresStore.createOpportunityPartnerScopeProposal(
            principal.subject, organizationId, candidateScopeProposal[1], {
              scopeSnapshot: body.scopeSnapshot, rationale: body.rationale.trim(), expiresAt: body.expiresAt
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const scopeProposalTransition = url.pathname.match(/^\/api\/partner-scope-proposals\/([0-9a-f-]{36})\/(counter|accept|decline|withdraw)$/i);
        if (scopeProposalTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          const action = ({ counter: "countered", accept: "accepted", decline: "declined", withdraw: "withdrawn" })[scopeProposalTransition[2]];
          if (!body || typeof body !== "object" || Array.isArray(body)
            || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))
            || (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(body.conflictStatus)
              || (body.conflictStatus === "mitigated" && (typeof body.mitigationPlan !== "string"
                || body.mitigationPlan.trim().length < 20 || body.mitigationPlan.length > 2_000))))) {
            return send(res, 422, { error: "invalid_partner_scope_proposal_transition", requestId });
          }
          const data = await postgresStore.transitionOpportunityPartnerScopeProposal(
            principal.subject, organizationId, scopeProposalTransition[1], action, {
              reason: body.reason,
              responseSnapshot: action === "accepted"
                ? { conflictStatus: body.conflictStatus, mitigationPlan: body.mitigationPlan ?? null } : {}
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const scopeAgreement = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/scope-agreement$/i);
        if (scopeAgreement && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.proposalId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.proposalId)) {
            return send(res, 422, { error: "invalid_partner_scope_agreement", requestId });
          }
          const data = await postgresStore.createOpportunityPartnerScopeAgreement(
            principal.subject, organizationId, { invitationId: scopeAgreement[1], proposalId: body.proposalId },
            idempotencyKey, requestId
          );
          return send(res, data.created === false || data.replayed ? 200 : 201, { data, requestId });
        }
        const scopeAgreementTransition = url.pathname.match(/^\/api\/scope-agreements\/([0-9a-f-]{36})\/(approve-originator|approve-partner|revoke)$/i);
        if (scopeAgreementTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))) {
            return send(res, 422, { error: "invalid_scope_agreement_transition", requestId });
          }
          const action = ({
            "approve-originator": "originator_approved",
            "approve-partner": "partner_approved",
            revoke: "revoked"
          })[scopeAgreementTransition[2]];
          const data = await postgresStore.transitionOpportunityPartnerScopeAgreement(
            principal.subject, organizationId, scopeAgreementTransition[1], action,
            { reason: body.reason }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/funder-engagements" && req.method === "GET") {
          const page = await postgresStore.listFunderEngagements(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        if (url.pathname === "/api/funder-engagements" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 4_096);
          const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !uuid.test(body.candidateOwnerOrganizationId || "") || !uuid.test(body.candidateId || "")
            || !Number.isSafeInteger(body.candidateVersion) || body.candidateVersion < 1
            || typeof body.candidateSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.candidateSnapshotSha256)) {
            return send(res, 422, { error: "invalid_funder_engagement", requestId });
          }
          const data = await postgresStore.createFunderEngagement(principal.subject, organizationId, body, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const funderEngagementTransition = url.pathname.match(/^\/api\/funder-engagements\/([0-9a-f-]{36})\/(withdraw-interest|request-due-diligence|submit-due-diligence|issue-indicative-terms|close)$/i);
        if (funderEngagementTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 16_384);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.length > 2_000))
            || (body.details !== undefined && (!body.details || typeof body.details !== "object" || Array.isArray(body.details)))) {
            return send(res, 422, { error: "invalid_funder_engagement_transition", requestId });
          }
          const action = ({
            "withdraw-interest": "interest_withdrawn",
            "request-due-diligence": "due_diligence_requested",
            "submit-due-diligence": "due_diligence_submitted",
            "issue-indicative-terms": "indicative_terms_issued",
            close: "closed"
          })[funderEngagementTransition[2]];
          const data = await postgresStore.transitionFunderEngagement(principal.subject, organizationId,
            funderEngagementTransition[1], action, body, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/funding-commitments" && req.method === "GET") {
          const engagementId = url.searchParams.get("engagementId") || null;
          const data = await postgresStore.listFundingCommitments(principal.subject, organizationId, engagementId);
          return send(res, 200, { ...data, requestId });
        }
        if (url.pathname === "/api/funding-commitments" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 24_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.engagementId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{12}$/i.test(body.engagementId)
            || typeof body.amount !== "number" || !Number.isFinite(body.amount) || body.amount <= 0
            || typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency)
            || !body.termsSnapshot || typeof body.termsSnapshot !== "object" || Array.isArray(body.termsSnapshot)) {
            return send(res, 422, { error: "invalid_funding_commitment", requestId });
          }
          const data = await postgresStore.createFundingCommitment(principal.subject, organizationId, body, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingCommitmentTransition = url.pathname.match(/^\/api\/funding-commitments\/([0-9a-f-]{36})\/(accept|confirm-agreement|cancel)$/i);
        if (fundingCommitmentTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 422, { error: "invalid_funding_commitment_transition", requestId });
          const action = ({ accept: "accepted", "confirm-agreement": "agreement_confirmed", cancel: "cancelled" })[fundingCommitmentTransition[2]];
          const data = await postgresStore.transitionFundingCommitment(principal.subject, organizationId,
            fundingCommitmentTransition[1], action, body, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingDisbursementCollection = url.pathname.match(/^\/api\/funding-commitments\/([0-9a-f-]{36})\/disbursements$/i);
        if (fundingDisbursementCollection && req.method === "GET") {
          const data = await postgresStore.listFundingDisbursements(principal.subject, organizationId, fundingDisbursementCollection[1]);
          return send(res, 200, { ...data, requestId });
        }
        if (fundingDisbursementCollection && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !Number.isSafeInteger(body.installmentNumber) || typeof body.amount !== "number"
            || typeof body.currency !== "string" || typeof body.scheduledDate !== "string") {
            return send(res, 422, { error: "invalid_funding_disbursement", requestId });
          }
          const data = await postgresStore.createFundingDisbursement(principal.subject, organizationId,
            { ...body, commitmentId: fundingDisbursementCollection[1] }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingDisbursementTransition = url.pathname.match(/^\/api\/funding-disbursements\/([0-9a-f-]{36})\/(paid|reverse|cancel)$/i);
        if (fundingDisbursementTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 422, { error: "invalid_funding_disbursement_transition", requestId });
          const action = ({ paid: "paid", reverse: "reversed", cancel: "cancelled" })[fundingDisbursementTransition[2]];
          const data = await postgresStore.transitionFundingDisbursement(principal.subject, organizationId,
            fundingDisbursementTransition[1], action, body, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/coalition-execution-workspaces" && req.method === "GET") {
          const page = await postgresStore.listCoalitionExecutionWorkspaces(principal.subject, organizationId);
          return send(res, 200, { ...page, requestId });
        }
        const milestoneList = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/milestones$/i);
        if (milestoneList && req.method === "GET") {
          const page = await postgresStore.listCoalitionExecutionMilestones(principal.subject, organizationId, milestoneList[1]);
          return send(res, 200, { ...page, requestId });
        }
        const evaluatorAuthorizations = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evaluator-authorizations$/i);
        if (evaluatorAuthorizations && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 12_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.evaluatorOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evaluatorOrganizationId)
            || !["authorized", "revoked"].includes(body.action)
            || typeof body.independenceDeclaration !== "string" || body.independenceDeclaration.trim().length < 30 || body.independenceDeclaration.length > 2000
            || !body.conflictDisclosure || typeof body.conflictDisclosure !== "object" || Array.isArray(body.conflictDisclosure)
            || Buffer.byteLength(JSON.stringify(body.conflictDisclosure), "utf8") > 8000) {
            return send(res, 422, { error: "invalid_evaluator_authorization", requestId });
          }
          const data = await postgresStore.recordCoalitionExecutionEvaluatorAuthorization(
            principal.subject, organizationId, evaluatorAuthorizations[1], body, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const independentVerifications = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/independent-verifications$/i);
        if (independentVerifications && req.method === "GET") {
          const page = await postgresStore.listCoalitionExecutionIndependentVerifications(
            principal.subject, organizationId, independentVerifications[1]
          );
          return send(res, 200, { ...page, requestId });
        }
        if (independentVerifications && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 16_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.outcomeId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.outcomeId)
            || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evidenceId)
            || !["verified", "not_verified", "inconclusive"].includes(body.decision)
            || typeof body.evidenceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.evidenceSha256)
            || typeof body.appointmentSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.appointmentSnapshotSha256)) {
            return send(res, 422, { error: "invalid_independent_verification", requestId });
          }
          const data = await postgresStore.recordCoalitionExecutionIndependentVerification(
            principal.subject, organizationId, { ...body, workspaceId: independentVerifications[1] }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const evidenceList = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evidence$/i);
        if (evidenceList && req.method === "GET") {
          const page = await postgresStore.listCoalitionExecutionEvidence(principal.subject, organizationId, evidenceList[1]);
          return send(res, 200, { ...page, requestId });
        }
        const coalitionMilestones = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/milestones$/i);
        if (coalitionMilestones && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 24_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.title !== "string" || body.title.trim().length < 5 || body.title.length > 240
            || typeof body.description !== "string" || body.description.trim().length < 20 || body.description.length > 3_000
            || typeof body.responsibleOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.responsibleOrganizationId)
            || !Array.isArray(body.acceptanceCriteria) || body.acceptanceCriteria.length < 1 || body.acceptanceCriteria.length > 30
            || (body.targetDate !== undefined && body.targetDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(body.targetDate))) {
            return send(res, 422, { error: "invalid_coalition_execution_milestone", requestId });
          }
          const data = await postgresStore.createCoalitionExecutionMilestone(
            principal.subject, organizationId, coalitionMilestones[1], {
              title: body.title.trim(), description: body.description.trim(),
              responsibleOrganizationId: body.responsibleOrganizationId, targetDate: body.targetDate ?? null,
              acceptanceCriteria: body.acceptanceCriteria
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const milestoneTransition = url.pathname.match(/^\/api\/coalition-execution-milestones\/([0-9a-f-]{36})\/(start|block|submit|accept|reject|reopen|cancel)$/i);
        if (milestoneTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          const action = ({ start: "started", block: "blocked", submit: "submitted", accept: "accepted", reject: "rejected", reopen: "reopened", cancel: "cancelled" })[milestoneTransition[2]];
          if (!body || typeof body !== "object" || Array.isArray(body)
            || (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.length > 2_000))) {
            return send(res, 422, { error: "invalid_coalition_milestone_transition", requestId });
          }
          const data = await postgresStore.transitionCoalitionExecutionMilestone(
            principal.subject, organizationId, milestoneTransition[1], action, { note: body.note }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const coalitionEvidence = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evidence$/i);
        if (coalitionEvidence && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 32_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.title !== "string" || typeof body.description !== "string"
            || typeof body.sourceUrl !== "string" || typeof body.contentSha256 !== "string"
            || typeof body.evidenceType !== "string") return send(res, 422, { error: "invalid_coalition_execution_evidence", requestId });
          const data = await postgresStore.submitCoalitionExecutionEvidence(
            principal.subject, organizationId, coalitionEvidence[1], {
              milestoneId: body.milestoneId ?? null, evidenceType: body.evidenceType,
              title: body.title, description: body.description, sourceUrl: body.sourceUrl,
              contentSha256: body.contentSha256, metricSnapshot: body.metricSnapshot ?? {}
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const coalitionOutcomes = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/outcomes$/i);
        if (coalitionOutcomes && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 16_384);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{12}$/i.test(body.evidenceId)
            || typeof body.metricCode !== "string" || typeof body.metricName !== "string"
            || typeof body.value !== "number" || !Number.isFinite(body.value)
            || typeof body.unit !== "string" || typeof body.measurementMethod !== "string"
            || typeof body.measurementPeriodStart !== "string" || typeof body.measurementPeriodEnd !== "string") {
            return send(res, 422, { error: "invalid_coalition_execution_outcome", requestId });
          }
          const data = await postgresStore.reportCoalitionExecutionOutcome(
            principal.subject, organizationId, coalitionOutcomes[1], body.evidenceId, {
              metricCode: body.metricCode, metricName: body.metricName, value: body.value,
              unit: body.unit, baselineValue: body.baselineValue ?? null,
              targetValue: body.targetValue ?? null, measurementMethod: body.measurementMethod,
              measurementPeriodStart: body.measurementPeriodStart,
              measurementPeriodEnd: body.measurementPeriodEnd
            }, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const evidenceReview = url.pathname.match(/^\/api\/coalition-execution-evidence\/([0-9a-f-]{36})\/review$/i);
        if (evidenceReview && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["accepted", "rejected"].includes(body.decision)
            || typeof body.reason !== "string" || body.reason.trim().length < 10 || body.reason.length > 2_000) {
            return send(res, 422, { error: "invalid_coalition_evidence_review", requestId });
          }
          const data = await postgresStore.reviewCoalitionExecutionEvidence(
            principal.subject, organizationId, evidenceReview[1], body.decision, body.reason, idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const candidatePartnerInvitation = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/partner-invitations$/i);
        if (candidatePartnerInvitation && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 64_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.partnerOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.partnerOrganizationId)
            || !body.scopeSnapshot || typeof body.scopeSnapshot !== "object" || Array.isArray(body.scopeSnapshot)
            || Buffer.byteLength(JSON.stringify(body.scopeSnapshot), "utf8") > 20_000
            || !body.dueDiligenceSnapshot || typeof body.dueDiligenceSnapshot !== "object" || Array.isArray(body.dueDiligenceSnapshot)
            || Buffer.byteLength(JSON.stringify(body.dueDiligenceSnapshot), "utf8") > 30_000
            || typeof body.message !== "string" || body.message.trim().length < 20 || body.message.length > 2_000
            || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))
            || !["no_known_conflict", "mitigated"].includes(body.dueDiligenceSnapshot.conflictReview)
            || (body.dueDiligenceSnapshot.conflictReview === "mitigated" && (typeof body.dueDiligenceSnapshot.mitigationPlan !== "string" || body.dueDiligenceSnapshot.mitigationPlan.trim().length < 20 || body.dueDiligenceSnapshot.mitigationPlan.length > 2_000))) return send(res, 422, { error: "invalid_opportunity_partner_invitation", requestId });
          const data = await postgresStore.createOpportunityPartnerInvitation(principal.subject, organizationId, {
            candidateId: candidatePartnerInvitation[1], partnerOrganizationId: body.partnerOrganizationId,
            scopeSnapshot: body.scopeSnapshot, dueDiligenceSnapshot: body.dueDiligenceSnapshot,
            message: body.message.trim(), expiresAt: body.expiresAt
          }, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/partner-invitations" && req.method === "GET") {
          const page = await postgresStore.listOpportunityPartnerInvitations(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        const partnerInvitationTransition = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/(respond|confirm|withdraw)$/i);
        if (partnerInvitationTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          const operation = partnerInvitationTransition[2];
          const action = operation === "respond" ? body?.action : operation === "confirm" ? "confirmed" : "withdrawn";
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !["accepted", "declined", "confirmed", "withdrawn"].includes(action)
            || (operation === "respond" && !["accepted", "declined"].includes(action))
            || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))
            || (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(body.conflictStatus)
              || (body.conflictStatus === "mitigated" && (typeof body.mitigationPlan !== "string" || body.mitigationPlan.trim().length < 20 || body.mitigationPlan.length > 2_000))))) return send(res, 422, { error: "invalid_opportunity_partner_invitation_transition", requestId });
          const data = await postgresStore.transitionOpportunityPartnerInvitation(
            principal.subject, organizationId, partnerInvitationTransition[1], action,
            { reason: body.reason, responseSnapshot: action === "accepted" ? { conflictStatus: body.conflictStatus, mitigationPlan: body.mitigationPlan ?? null } : {} },
            idempotencyKey, requestId
          );
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/needs" && req.method === "GET") {
          const page = await postgresStore.listUnfundedNeeds(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          const now = new Date();
          const data = page.data.map(need => ({
            ...need,
            readiness: assessNeedReadiness({
              id: need.id,
              organizationId,
              title: need.title,
              problemStatement: need.problem_statement,
              category: need.category,
              geographies: need.geographies,
              requestedCapabilities: need.requested_capabilities,
              urgency: need.urgency,
              beneficiaryEstimate: need.beneficiary_estimate === null ? null : Number(need.beneficiary_estimate),
              budget: need.budget_currency ? {
                currency: need.budget_currency,
                minimum: Number(need.budget_min),
                maximum: Number(need.budget_max),
                basis: need.budget_basis
              } : null,
              evidence: need.evidence
            }, { now })
          }));
          return send(res, 200, { ...page, data, requestId });
        }
        if (url.pathname === "/api/needs" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const parsed = validateNeedSubmission(await readJson(req, 16_384));
          if (!parsed.ok) return send(res, 422, { error: "validation_failed", details: parsed.errors, requestId });
          const data = await postgresStore.createUnfundedNeed(principal.subject, organizationId, parsed.value, idempotencyKey, requestId);
          return send(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/compliance/summary" && req.method === "GET") {
          const data = await postgresStore.getComplianceOperationsSummary(principal.subject, organizationId);
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/compliance/assessments" && req.method === "GET") {
          const page = await postgresStore.listComplianceAssessments(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 25, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        if (url.pathname === "/api/compliance/assessments" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
            return send(res, 400, { error: "valid_idempotency_key_required", requestId });
          }
          const body = await readJson(req, 16_384);
          const assessment = assessGrantCompliance(body);
          if (!assessment.ok) return send(res, 422, { error: "validation_failed", details: assessment.errors, requestId });
          const data = await postgresStore.createComplianceAssessment(principal.subject, organizationId, {
            idempotencyKey,
            projectId: body.projectId || null,
            jurisdiction: body.jurisdiction,
            actor: body.actor,
            assessment
          }, requestId);
          return send(res, 201, { data, requestId });
        }
        const evidenceTaskMatch = url.pathname.match(/^\/api\/compliance\/assessments\/([0-9a-f-]{36})\/tasks\/([0-9a-f-]{36})\/evidence$/i);
        if (evidenceTaskMatch && req.method === "GET") {
          const data = await postgresStore.listComplianceTaskEvidence(principal.subject, organizationId, evidenceTaskMatch[1], evidenceTaskMatch[2]);
          return send(res, 200, { data, requestId });
        }
        if (evidenceTaskMatch && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evidenceId)) {
            return send(res, 422, { error: "valid_evidence_id_required", requestId });
          }
          const data = await postgresStore.linkComplianceTaskEvidence(principal.subject, organizationId, evidenceTaskMatch[1], evidenceTaskMatch[2], body.evidenceId, requestId);
          return send(res, 201, { data, requestId });
        }
        const evidenceReviewMatch = url.pathname.match(/^\/api\/compliance\/evidence\/([0-9a-f-]{36})\/review$/i);
        if (evidenceReviewMatch && req.method === "PATCH") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body) || !["accepted","rejected"].includes(body.reviewStatus) || (body.reviewNote !== undefined && body.reviewNote !== null && (typeof body.reviewNote !== "string" || body.reviewNote.length > 2000))) {
            return send(res, 422, { error: "invalid_evidence_review", requestId });
          }
          const data = await postgresStore.reviewComplianceTaskEvidence(principal.subject, organizationId, evidenceReviewMatch[1], body, requestId);
          return send(res, 200, { data, requestId });
        }
        const complianceParts = url.pathname.split("/").filter(Boolean);
        if (complianceParts.length === 4 && complianceParts[0] === "api" && complianceParts[1] === "compliance" && complianceParts[2] === "assessments" && req.method === "GET") {
          const data = await postgresStore.getComplianceAssessment(principal.subject, organizationId, decodeURIComponent(complianceParts[3]));
          return data ? send(res, 200, { data, requestId }) : send(res, 404, { error: "not_found", requestId });
        }
        if (complianceParts.length === 7 && complianceParts[0] === "api" && complianceParts[1] === "compliance" && complianceParts[2] === "assessments" && complianceParts[4] === "tasks" && complianceParts[6] === "status" && req.method === "PATCH") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const body = await readJson(req, 8_192);
          const statuses = ["complete","in_progress","missing","not_applicable"];
          const errors = [];
          if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 422, { error: "validation_failed", details: ["request_body_must_be_object"], requestId });
          if (!statuses.includes(body.status)) errors.push("valid_task_status_required");
          if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) errors.push("expected_version_required");
          if (body.owner !== undefined && body.owner !== null && (typeof body.owner !== "string" || body.owner.trim().length > 120)) errors.push("invalid_owner");
          if (body.dueDate !== undefined && body.dueDate !== null && (typeof body.dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate) || !Number.isFinite(Date.parse(body.dueDate + "T00:00:00Z")) || new Date(body.dueDate + "T00:00:00Z").toISOString().slice(0,10) !== body.dueDate)) errors.push("invalid_due_date");
          for (const key of ["estimatedHours","estimatedEffortCost"]) if (body[key] !== undefined && body[key] !== null && (typeof body[key] !== "number" || !Number.isFinite(body[key]) || body[key] < 0 || body[key] > 1000000000)) errors.push("invalid_" + key);
          if (body.currency !== undefined && body.currency !== null && (typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency))) errors.push("invalid_currency");
          if (body.estimatedEffortCost !== undefined && body.estimatedEffortCost !== null && (typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency))) errors.push("currency_required_for_effort_cost");
          if (body.status === "not_applicable" && body.reviewerApprovedNotApplicable !== true) errors.push("reviewer_approval_required");
          if (errors.length) return send(res, 422, { error: "validation_failed", details: errors, requestId });
          const data = await postgresStore.updateComplianceTask(
            principal.subject, organizationId, decodeURIComponent(complianceParts[3]),
            decodeURIComponent(complianceParts[5]),
            { ...body, owner: body.owner?.trim() || null }, requestId
          );
          return send(res, 200, { data, requestId });
        }
        if (url.pathname === "/api/audit/verify" && req.method === "GET") {
          const result = await postgresStore.verifyAuditChain(principal.subject, organizationId, {
            maxEvents: queryInteger(url.searchParams.get("maxEvents"), 10_000, 1, 10_000)
          });
          return send(res, 200, { data: result, requestId });
        }
        if (url.pathname === "/api/audit" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 50);
          const offset = Number(url.searchParams.get("offset") || 0);
          const data = await postgresStore.listAuditEvents(principal.subject, organizationId, { limit, offset });
          return send(res, 200, { data, count: data.length, requestId });
        }
        if (url.pathname === "/api/projects" && req.method === "GET") {
          const page = await postgresStore.listProjects(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { ...page, requestId });
        }
        if (url.pathname === "/api/projects" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const parsed = validateProject(await readJson(req));
          if (!parsed.ok || !parsed.value.name) return send(res, 422, { error: "validation_failed", details: parsed.errors || ["project_name_required"], requestId });
          const data = await postgresStore.createProject(principal.subject, organizationId, parsed.value, requestId);
          return send(res, 201, { data, requestId });
        }

        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length === 3 && req.method === "GET") {
          const id = decodeURIComponent(parts[2]);
          const data = await postgresStore.getProject(principal.subject, organizationId, id);
          return data ? send(res, 200, { data, requestId }) : send(res, 404, { error: "not_found", requestId });
        }
        if (parts.length === 4 && parts[3] === "evidence" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return send(res, 415, { error: "application_json_required", requestId });
          const id = decodeURIComponent(parts[2]);
          const body = await readJson(req);
          const parsed = validateProject({ evidence: [body] });
          if (!parsed.ok || parsed.value.evidence.length !== 1) return send(res, 422, { error: "evidence_must_include_type_and_https_reference", requestId });
          const project = await postgresStore.getProject(principal.subject, organizationId, id);
          if (!project) return send(res, 404, { error: "not_found", requestId });
          const data = await postgresStore.addProjectEvidence(principal.subject, organizationId, id, parsed.value.evidence[0], requestId);
          return data ? send(res, 201, { data, requestId }) : send(res, 409, { error: "evidence_already_exists", requestId });
        }
        if (parts.length === 4 && parts[3] === "matches" && req.method === "POST") {
          const id = decodeURIComponent(parts[2]);
          const project = await postgresStore.getProject(principal.subject, organizationId, id);
          if (!project) return send(res, 404, { error: "not_found", requestId });
          const evidence = await postgresStore.listProjectEvidence(principal.subject, organizationId, id);
          const projectInput = {
            name: project.name,
            description: project.description,
            themes: project.themes,
            applicantType: project.applicant_type,
            countryCode: project.country_code,
            openSource: project.open_source,
            licenseSpdx: project.license_spdx,
            evidence: evidence.map(item => ({ type: item.evidence_type, title: item.title, reference: item.reference_url }))
          };
          const opportunities = await listCatalogue();
          const matches = opportunities.map(opportunity => ({
            opportunity,
            match: scoreOpportunity(projectInput, opportunity)
          })).sort((a, b) => b.match.score - a.match.score);
          const inputFingerprint = createHash("sha256").update(JSON.stringify(projectInput)).digest("hex");
          const catalogueSnapshot = opportunities.map(item => ({
            id: item.id,
            sourceUrl: item.sourceUrl,
            name: item.name,
            funder: item.funder,
            themes: item.themes,
            applicantTypes: item.applicantTypes,
            requirements: item.requirements,
            deadline: item.deadline,
            verificationStatus: item.verificationStatus,
            sourceHealthStatus: item.sourceHealthStatus,
            lastVerifiedAt: item.lastVerifiedAt,
            status: item.status,
            lastChecked: item.lastChecked,
            updatedAt: item.updatedAt
          })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
          const catalogueFingerprint = createHash("sha256").update(JSON.stringify(catalogueSnapshot)).digest("hex");
          const run = await postgresStore.recordMatchRun(principal.subject, organizationId, id, {
            algorithmVersion: "matching-v2",
            inputFingerprint,
            catalogueFingerprint,
            results: matches
          }, requestId);
          return send(res, 201, { data: run, matches, requestId });
        }
        return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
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
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      "cross-origin-opener-policy": "same-origin",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "origin-agent-cluster": "?1",
      "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
    });
    return res.end(req.method === "HEAD" ? undefined : body);
  } catch (error) {
    if (error instanceof URIError) return send(res, 400, { error: "malformed_path_encoding", requestId });
    if (error.code === "ENOENT") return send(res, 404, { error: "not_found", requestId });
    if (error.code === "ORGANIZATION_ACCESS_DENIED") return send(res, 403, { error: "organization_access_denied", requestId });
    if (error.code === "OPPORTUNITY_NOT_FOUND") return send(res, 404, { error: "opportunity_not_found", requestId });
    if (error.code === "OPPORTUNITY_SIGNAL_CANDIDATE_NOT_FOUND") return send(res, 404, { error: "signal_candidate_not_found", requestId });
    if (error.code === "OPPORTUNITY_SIGNAL_CANDIDATE_ALREADY_REVIEWED") return send(res, 409, { error: "signal_candidate_already_reviewed", requestId });
    if (error.code === "OPPORTUNITY_SIGNAL_REVIEW_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "OPPORTUNITY_SIGNAL_CANDIDATE_SUPERSEDED") return send(res, 409, { error: "signal_candidate_superseded", requestId });
    if (error.code === "OPPORTUNITY_SIGNAL_SOURCE_NOT_REACHABLE") return send(res, 409, { error: "signal_source_not_reachable", requestId });
    if (error.code === "SOURCE_SNAPSHOT_NOT_FOUND") return send(res, 404, { error: "source_snapshot_not_found", requestId });
    if (error.code === "INVALID_REVIEW_TRANSITION") return send(res, 409, { error: "invalid_review_transition", requestId });
    if (error.code === "SOURCE_SNAPSHOT_CHANGED") return send(res, 409, { error: "source_snapshot_changed", requestId });
    if (error.code === "PARTNER_PROFILE_NOT_FOUND") return send(res, 404, { error: "partner_profile_not_found", requestId });
    if (error.code === "PARTNER_PROFILE_REVIEW_STATE_CONFLICT") return send(res, 409, { error: "partner_profile_review_state_conflict", requestId });
    if (error.code === "PARTNER_PROFILE_SNAPSHOT_CHANGED") return send(res, 409, { error: "partner_profile_snapshot_changed", requestId });
    if (error.code === "PARTNER_PROFILE_EVIDENCE_REQUIRED") return send(res, 409, { error: "partner_profile_evidence_required", requestId });
    if (error.code === "PARTNER_PROFILE_REVIEW_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "PARTNER_CAPACITY_NETWORK_SHARING_REQUIRES_VERIFIED_PROFILE") return send(res, 409, { error: "verified_discoverable_partner_profile_required", requestId });
    if (error.code === "PARTNER_CAPACITY_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "PARTNER_CAPACITY_DECLARATION_NOT_FOUND") return send(res, 404, { error: "partner_capacity_declaration_not_found", requestId });
    if (error.code === "PARTNER_CAPACITY_ALREADY_WITHDRAWN") return send(res, 409, { error: "partner_capacity_already_withdrawn", requestId });
    if (error.code === "PARTNER_CONFLICT_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "NEED_NOT_FOUND") return send(res, 404, { error: "need_not_found", requestId });
    if (error.code === "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE") return send(res, 409, { error: "consortium_consent_not_active", requestId });
    if (error.code === "NEED_CONSORTIUM_INVITATION_ALREADY_ACTIVE") return send(res, 409, { error: "consortium_invitation_already_active", requestId });
    if (error.code === "NEED_CONSORTIUM_INVITATION_NOT_FOUND") return send(res, 404, { error: "consortium_invitation_not_found", requestId });
    if (error.code === "NEED_CONSORTIUM_INVITATION_ALREADY_RESOLVED") return send(res, 409, { error: "consortium_invitation_already_resolved", requestId });
    if (error.code === "NEED_CONSORTIUM_INVITATION_EXPIRED") return send(res, 409, { error: "consortium_invitation_expired", requestId });
    if (error.code === "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "CANDIDATE_REVISION_NOT_FOUND") return send(res, 404, { error: "candidate_not_found", requestId });
    if (error.code === "CANDIDATE_SOURCE_AMENDMENT_NOT_FOUND" || error.code === "CANDIDATE_SOURCE_AMENDMENT_BASE_NOT_FOUND"
      || (error.code === "P0002" && /candidate_source_amendment_(?:not_found|candidate_not_found)/.test(error.message || ""))) return send(res, 404, { error: "candidate_source_amendment_not_found", requestId });
    if (error.code === "CANDIDATE_SOURCE_AMENDMENT_IDEMPOTENCY_KEY_REUSED"
      || (error.code === "23505" && error.message?.includes("candidate_source_amendment_idempotency_key_reused"))) return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "40001" && error.message?.includes("candidate_source_amendment_stale_base_version")) return send(res, 409, { error: "candidate_source_amendment_stale_base_version", requestId });
    if (error.code === "40001" && error.message?.includes("candidate_source_amendment_originator_snapshot_race")) return send(res, 409, { error: "candidate_source_amendment_originator_snapshot_changed", requestId });
    if (error.code === "23505" && error.message?.includes("funding_program_concept_source_amendments_one_pending_idx")) return send(res, 409, { error: "candidate_source_amendment_already_pending", requestId });
    if (error.code === "55000" && /candidate_source_amendment_(?:base_snapshot_mismatch|candidate_not_editable|requires_submitted_verified_needs|consent_or_invitation_required|consent_or_evidence_no_longer_active|not_pending|has_no_active_approval|already_approved_by_originator|approval_must_be_revoked|originator_integrity_failure)/.test(error.message || "")) return send(res, 409, { error: "candidate_source_amendment_state_conflict", requestId });
    if (error.code === "42501" && /candidate_source_amendment_(?:editor_required|originator_admin_required)/.test(error.message || "")) return send(res, 403, { error: "candidate_source_amendment_access_denied", requestId });
    if (error.code === "42501" && error.message?.includes("organization_is_not_a_proposed_source_originator")) return send(res, 403, { error: "organization_is_not_a_proposed_source_originator", requestId });
    if (error.code === "22023" && error.message?.includes("candidate_source_amendment_no_source_change")) return send(res, 422, { error: "candidate_source_amendment_requires_source_change", requestId });

    if (error.code === "40001" && error.message?.includes("candidate_revision_stale_expected_version")) return send(res, 409, { error: "candidate_revision_stale_expected_version", requestId });
    if (error.code === "23505" && error.message?.includes("candidate_revision_idempotency_key_reused")) return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "55000" && error.message?.includes("candidate_revision_lifecycle_not_editable")) return send(res, 409, { error: "candidate_revision_lifecycle_not_editable", requestId });
    if (error.code === "55000" && error.message?.includes("candidate_source_consent_or_evidence_no_longer_active")) return send(res, 409, { error: "candidate_source_consent_or_verified_evidence_not_active", requestId });
    if (error.code === "FUNDING_PROGRAM_CONCEPT_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "OPPORTUNITY_CANDIDATE_NOT_READY_FOR_PARTNER_OUTREACH") return send(res, 409, { error: "candidate_not_ready_for_partner_outreach", requestId });
    if (error.code === "OPPORTUNITY_PARTNER_NOT_DISCOVERABLE") return send(res, 409, { error: "partner_not_verified_and_discoverable", requestId });
    if (error.code === "OPPORTUNITY_PARTNER_CONFLICT_REVIEW_REQUIRED") return send(res, 409, { error: "partner_conflict_review_required", requestId });
    if (error.code === "OPPORTUNITY_PARTNER_INVITATION_ALREADY_ACTIVE") return send(res, 409, { error: "partner_invitation_already_active", requestId });
    if (error.code === "COALITION_AGREEMENT_IDEMPOTENCY_KEY_REUSED" || error.code === "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "COALITION_AGREEMENT_NOT_FOUND") return send(res, 404, { error: "coalition_agreement_not_found", requestId });
    if (error.code === "COALITION_EXECUTION_WORKSPACE_NOT_FOUND" || error.code === "COALITION_EXECUTION_MILESTONE_NOT_FOUND" || error.code === "COALITION_EXECUTION_EVIDENCE_NOT_FOUND") return send(res, 404, { error: "coalition_execution_resource_not_found", requestId });
    if (error.code === "COALITION_AGREEMENT_SCOPE_NOT_ACCEPTED" || error.code === "COALITION_EXECUTION_NOT_APPROVED" || error.code === "COALITION_AGREEMENT_PRECONDITION_CONFLICT") return send(res, 409, { error: "coalition_execution_preconditions_not_met", requestId });
    if (error.code === "COALITION_SCOPE_AGREEMENT_PARTY_REQUIRED") return send(res, 403, { error: "coalition_scope_agreement_party_required", requestId });
    if (error.code === "COALITION_EXECUTION_WORKSPACE_NOT_ACTIVE") return send(res, 409, { error: "coalition_execution_workspace_not_active", requestId });
    if (error.code === "PARTNER_SCOPE_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "PARTNER_SCOPE_PROPOSAL_NOT_FOUND") return send(res, 404, { error: "partner_scope_proposal_not_found", requestId });
    if (error.code === "PARTNER_SCOPE_NEGOTIATION_NOT_ACTIVE") return send(res, 409, { error: "partner_scope_negotiation_not_active", requestId });
    if (error.code === "PARTNER_SCOPE_PRECONDITION_CONFLICT" && /partner_scope_counterproposal_required/.test(error.message ?? "")) return send(res, 409, { error: "partner_scope_counterproposal_required", requestId });
    if (error.code === "PARTNER_SCOPE_PRECONDITION_CONFLICT" && /partner_scope_candidate_or_partner_snapshot_stale/.test(error.message ?? "")) return send(res, 409, { error: "partner_scope_candidate_or_partner_snapshot_stale", requestId });
    if (error.code === "PARTNER_SCOPE_PRECONDITION_CONFLICT" && /partner_scope_candidate_source_access_stale/.test(error.message ?? "")) return send(res, 409, { error: "partner_scope_candidate_source_access_stale", requestId });

    if (error.code === "PARTNER_SCOPE_PROPOSAL_NOT_FOUND") return send(res, 404, { error: "partner_scope_proposal_not_found", requestId });
    if (error.code === "55000" && error.message?.includes("partner_scope_counter_invalid")) return send(res, 409, { error: "partner_scope_counter_not_allowed", requestId });
    if (error.code === "55000" && error.message?.includes("partner_scope_submission_invalid")) return send(res, 409, { error: "partner_scope_submission_not_allowed", requestId });
    if (error.code === "55000" && error.message?.includes("partner_scope_event_party_required")) return send(res, 403, { error: "partner_scope_party_required", requestId });

    if (error.code === "55000" && /partner_scope_(?:candidate_revision_stale|candidate_source_access_stale|partner_profile_stale|counterproposal_required|response_invalid|counter_invalid|withdrawal_invalid)/.test(error.message ?? "")) return send(res, 409, { error: "partner_scope_preconditions_changed", requestId });
    if (error.code === "22023" && error.message?.includes("partner_scope_conflict_declaration_required")) return send(res, 422, { error: "partner_conflict_declaration_required", requestId });
    if (error.code === "OPPORTUNITY_PARTNER_INVITATION_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "FUNDING_PROGRAM_CONCEPT_SOURCE_NEEDS_NOT_VERIFIED") return send(res, 409, { error: "candidate_source_needs_not_accessible_and_evidence_verified", requestId });
    if (error.code === "55000" && /partner_invitation_(?:candidate_approval_stale|candidate_source_access_stale|partner_profile_stale)/.test(error.message ?? "")) return send(res, 409, { error: "partner_invitation_preconditions_changed", requestId });
    if (error.code === "55000" && /partner_invitation_(?:originator|recipient)_conflict_review_required/.test(error.message ?? "")) return send(res, 409, { error: "partner_invitation_conflict_review_required", requestId });
    if (error.code === "22023" && error.message?.includes("partner_invitation_conflict_declaration_required")) return send(res, 422, { error: "partner_conflict_declaration_required", requestId });
    if (error.code === "55000" && error.message?.includes("candidate_source_consent_or_evidence_no_longer_active")) return send(res, 409, { error: "candidate_source_consent_or_verified_evidence_not_active", requestId });
    if (error.code === "23505" && error.message?.includes("candidate_approval_idempotency_key_reused")) return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "NEED_NOT_FOUND") return send(res, 404, { error: "need_not_found", requestId });
    if (error.code === "NEED_NOT_SHAREABLE") return send(res, 409, { error: "need_not_shareable", requestId });
    if (error.code === "NEED_SHARING_CONSENT_NOT_ACTIVE") return send(res, 409, { error: "need_sharing_consent_not_active", requestId });
    if (error.code === "NEED_SHARING_CONSENT_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "NEED_EVIDENCE_NOT_FOUND") return send(res, 404, { error: "need_evidence_not_found", requestId });
    if (error.code === "NEED_EVIDENCE_ALREADY_REVIEWED") return send(res, 409, { error: "need_evidence_already_reviewed", requestId });
    if (error.code === "NEED_EVIDENCE_REVIEW_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "NEED_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "COMPLIANCE_EVIDENCE_OR_TASK_NOT_FOUND") return send(res, 404, { error: "compliance_evidence_or_task_not_found", requestId });
    if (error.code === "COMPLIANCE_EVIDENCE_ALREADY_REVIEWED") return send(res, 409, { error: "compliance_evidence_already_reviewed", requestId });
    if (error.code === "COMPLIANCE_TASK_NOT_FOUND") return send(res, 404, { error: "compliance_task_not_found", requestId });
    if (error.code === "COMPLIANCE_PROJECT_NOT_FOUND") return send(res, 404, { error: "project_not_found", requestId });
    if (error.code === "COMPLIANCE_IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "COMPLIANCE_TASK_VERSION_CONFLICT") return send(res, 409, { error: "compliance_task_version_conflict", requestId });
    if (error.code === "IDEMPOTENCY_KEY_REUSED") return send(res, 409, { error: "idempotency_key_reused", requestId });
    if (error.code === "CATALOGUE_CAPACITY_EXCEEDED") return send(res, 503, { error: "catalogue_capacity_exceeded", requestId }, { "retry-after": "3600" });
    if (error.code === "23503") return send(res, 404, { error: "related_resource_not_found", requestId });
    if (error.code === "42501") return send(res, 403, { error: "database_policy_denied", requestId });
    if (error.code === "55000") return send(res, 409, { error: "resource_state_conflict", requestId });
    if (error.code === "23505") return send(res, 409, { error: "resource_conflict", requestId });
    if (error instanceof TypeError) return send(res, 400, { error: "invalid_request", requestId });
    if (error.status) return send(res, error.status, { error: error.message, requestId });
    process.stderr.write(JSON.stringify({ level: "error", requestId, message: error.message }) + "\n");
    return send(res, 500, { error: "internal_error", requestId });
  }
});

const port = Number(process.env.PORT || 4173);
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 50;
server.maxRequestsPerSocket = 1_000;
server.setTimeout(30_000, socket => socket.destroy());
server.on("clientError", (_error, socket) => {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});
server.listen(port, "0.0.0.0", () => process.stdout.write(`OpenGrant Atlas listening on ${port}\n`));

async function shutdown() {
  await new Promise(resolve => server.close(resolve));
  await sourceReviewPool?.end();
  await postgresStore?.close();
}
process.once("SIGTERM", () => { void shutdown().catch(error => {
  process.stderr.write(JSON.stringify({ level: "error", message: "shutdown_failed", detail: error.message }) + "\n");
  process.exitCode = 1;
}); });
process.once("SIGINT", () => { void shutdown().catch(error => {
  process.stderr.write(JSON.stringify({ level: "error", message: "shutdown_failed", detail: error.message }) + "\n");
  process.exitCode = 1;
}); });
