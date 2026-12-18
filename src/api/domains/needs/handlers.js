import { send } from "../../http.js";

const REVIEW_PATH = "/api/need-evidence/review-queue";
const REVIEW_PATTERN = /^\/api\/need-evidence\/([0-9a-f-]{36})\/review$/i;
const IDEMPOTENCY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handleNeedEvidenceReview({
  req, res, url, requestId, sourceReviewPool, verifyAccessToken,
  sourceReviewerSubjects, authenticateBearer, isSourceReviewer,
  queryInteger, readJson, listNeedEvidenceReviewQueue, decideNeedEvidence
}) {
  const reviewMatch = url.pathname.match(REVIEW_PATTERN);
  if (url.pathname !== REVIEW_PATH && !reviewMatch) return false;
  if (!sourceReviewPool) {
    send(res, 503, { error: "curator_storage_not_configured", requestId });
    return true;
  }
  const principal = await authenticateBearer(req.headers.authorization, verifyAccessToken);
  if (!principal) {
    send(res, 401, { error: "authentication_required", requestId }, { "www-authenticate": 'Bearer realm="opengrant-atlas"' });
    return true;
  }
  if (!isSourceReviewer(principal.subject, sourceReviewerSubjects)) {
    send(res, 403, { error: "source_reviewer_access_required", requestId });
    return true;
  }
  if (url.pathname === REVIEW_PATH && req.method === "GET") {
    const page = await listNeedEvidenceReviewQueue(sourceReviewPool, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { ...page, requestId });
    return true;
  }
  if (reviewMatch && req.method === "PATCH") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 8_192);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || !["verified", "disputed", "rejected"].includes(body.decision)
      || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000) {
      send(res, 422, { error: "invalid_need_evidence_review", requestId });
      return true;
    }
    const data = await decideNeedEvidence(sourceReviewPool, {
      evidenceId: reviewMatch[1], reviewer: principal.subject,
      decision: body.decision, note: body.note, idempotencyKey
    });
    send(res, 200, { data, requestId });
    return true;
  }
  send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, PATCH" });
  return true;
}
