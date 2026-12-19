import http from "node:http";
import { isTenantApiRoute } from "./api/tenant-route-matcher.js";
import { sendApiError } from "./api/error-response.js";
import { queryInteger, send, readJson } from "./api/http.js";
import { handleCatalogueRead } from "./api/domains/catalogue/handlers.js";
import { handleMatchingRequest } from "./api/domains/matching/handlers.js";
import { handleOpportunitySignals } from "./api/domains/opportunities/handlers.js";
import { handleComplianceAssessment } from "./api/domains/compliance/handlers.js";
import { handleNeedEvidenceReview } from "./api/domains/needs/handlers.js";
import { handlePartnerProfileReview } from "./api/domains/partners/handlers.js";
import { handlePartnerCapacity } from "./api/domains/partners/capacity-handlers.js";
import { handlePartnerCapacityReservations } from "./api/domains/partners/capacity-reservation-handlers.js";
import { handlePartnerProfile } from "./api/domains/partners/profile-handlers.js";
import { handlePartnerNetworkAndConflicts } from "./api/domains/partners/network-handlers.js";
import { handleSharedNetworkReads } from "./api/domains/needs/network-read-handlers.js";
import { handleNeedDeliveryPartnerMatches } from "./api/domains/needs/delivery-partner-handlers.js";
import { handleNeedConsortiumInvitations } from "./api/domains/needs/consortium-invitation-handlers.js";
import { handleNeedSharingConsents } from "./api/domains/needs/sharing-consent-handlers.js";
import { handleOpportunityCandidateLifecycle } from "./api/domains/opportunities/candidate-lifecycle-handlers.js";
import { handleFunderEngagements } from "./api/domains/funders/engagement-handlers.js";
import { handlePartnerScopeAgreements } from "./api/domains/partners/scope-agreement-handlers.js";
import { handleOpportunityPartnerInvitations } from "./api/domains/partners/invitation-handlers.js";
import { handleNeedSubmission } from "./api/domains/needs/submission-handlers.js";
import { handleComplianceWorkflow } from "./api/domains/compliance/workflow-handlers.js";
import { handleProjectRoutes } from "./api/domains/projects/handlers.js";
import { handleFundingLifecycle } from "./api/domains/funders/funding-lifecycle-handlers.js";
import { handleCoalitionExecution } from "./api/domains/execution/handlers.js";
import { handleSourceReviewReads } from "./api/domains/reviews/read-handlers.js";
import { handleReviewDecisions } from "./api/domains/reviews/decision-handlers.js";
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

const mime = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml" };
// API traffic has a deliberately separate budget from static assets so a page
// loading its JS/CSS/images cannot consume the caller's API allowance.
const apiRateLimiter = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 60, maxBuckets: 10_000 });
const staticRateLimiter = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 300, maxBuckets: 10_000 });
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
        if (await handlePartnerProfileReview({ req, res, url, requestId, sourceReviewPool, principal, queryInteger, readJson, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview })) return;
        if (await handleSourceReviewReads({ req, res, url, requestId, sourceReviewPool, queryInteger, getSourceReviewSummary, getSourceReviewSnapshot, listSourceReviewHistory, listSourceReviewQueue, countSourceReviewQueue, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory })) return;
        if (await handleReviewDecisions({ req, res, url, requestId, sourceReviewPool, principal, readJson, decideOpportunitySignal, decideSourceReview })) return;
        return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
      }
      if (await handleCatalogueRead({ req, res, url, requestId, storageDriver, postgresStore, store, queryOpportunities })) return;
      if (await handleOpportunitySignals({ req, res, url, requestId, postgresStore, listOpportunitySignals })) return;
      if (await handleComplianceAssessment({ req, res, url, requestId, readJson, assessGrantCompliance })) return;
      if (await handleNeedEvidenceReview({ req, res, url, requestId, sourceReviewPool, verifyAccessToken, sourceReviewerSubjects, authenticateBearer, isSourceReviewer, queryInteger, readJson, listNeedEvidenceReviewQueue, decideNeedEvidence })) return;
      if (await handleMatchingRequest({ req, res, url, requestId, readJson, validateProject, listCatalogue, scoreOpportunity })) return;
      if (req.method === "POST" && url.pathname === "/api/opportunities") {
        return send(res, 403, { error: "maintainer_authentication_required", requestId });
      }
      if (isTenantApiRoute(url.pathname)) { {
        if (!postgresStore) return send(res, 503, { error: "tenant_storage_not_configured", requestId });
        const principal = await authenticateBearer(req.headers.authorization, verifyAccessToken);
        if (!principal) return send(res, 401, { error: "authentication_required", requestId }, { "www-authenticate": 'Bearer realm="opengrant-atlas"' });
        const organizationId = req.headers["x-organization-id"];
        if (typeof organizationId !== "string") return send(res, 400, { error: "organization_context_required", requestId });

        if (await handlePartnerCapacity({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (await handlePartnerCapacityReservations({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (url.pathname === "/api/partner-profile/verification-history" && req.method === "GET") {
          const data = await postgresStore.listPartnerProfileVerificationHistory(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return send(res, 200, { data, requestId });
        }
        if (await handlePartnerProfile({ req, res, url, requestId, postgresStore, principal, organizationId, readJson })) return;
        if (await handlePartnerNetworkAndConflicts({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (await handleSharedNetworkReads({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger })) return;
        // The extracted handler delegates to postgresStore.matchDeliveryPartnersForNeed without bypassing tenant scope.
        if (await handleNeedDeliveryPartnerMatches({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger })) return;
        if (await handleNeedConsortiumInvitations({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (await handleNeedSharingConsents({ req, res, url, requestId, postgresStore, principal, organizationId, readJson })) return;
        // Tenant-gated handler owns /api/opportunity-candidates/:id/source-amendments and delegates createFundingProgramConceptSourceAmendment and recordFundingProgramConceptSourceAmendmentDecision to the store.
        if (await handleOpportunityCandidateLifecycle({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
                if (await handlePartnerScopeAgreements({ req, res, url, requestId, postgresStore, principal, organizationId, readJson })) return;
if (await handleFunderEngagements({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (await handleCoalitionExecution({ req, res, url, requestId, postgresStore, principal, organizationId, readJson })) return;
        if (await handleOpportunityPartnerInvitations({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson })) return;
        if (await handleNeedSubmission({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson, validateNeedSubmission, assessNeedReadiness })) return;
        if (await handleComplianceWorkflow({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson, assessGrantCompliance })) return;
        if (await handleProjectRoutes({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson, validateProject, listCatalogue, scoreOpportunity })) return;
        if (await handleComplianceWorkflow({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson, assessGrantCompliance })) return;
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
    return sendApiError(res, error, requestId, send);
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
