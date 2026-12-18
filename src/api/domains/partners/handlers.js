import { send } from "../../http.js";

const PARTNER_QUEUE_PATH = "/api/partner-review-queue";
const HISTORY_PATTERN = /^\/api\/partner-profiles\/([0-9a-f-]{36})\/verification-history$/i;
const REVIEW_PATTERN = /^\/api\/partner-profiles\/([0-9a-f-]{36})\/review$/i;
const IDEMPOTENCY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;

export async function handlePartnerProfileReview({
  req, res, url, requestId, sourceReviewPool, principal, queryInteger, readJson,
  listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview
}) {
  const historyMatch = url.pathname.match(HISTORY_PATTERN);
  const reviewMatch = url.pathname.match(REVIEW_PATTERN);
  if (url.pathname !== PARTNER_QUEUE_PATH && !historyMatch && !reviewMatch) return false;

  if (req.method === "GET" && url.pathname === PARTNER_QUEUE_PATH) {
    const page = await listPartnerProfileReviewQueue(sourceReviewPool, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { ...page, requestId });
    return true;
  }
  if (req.method === "GET" && historyMatch) {
    const history = await listPartnerProfileVerificationHistory(sourceReviewPool, historyMatch[1], {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { ...history, requestId });
    return true;
  }
  if (req.method === "POST" && reviewMatch) {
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
      || !["verified", "rejected", "revoked"].includes(body.decision)
      || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000
      || typeof body.expectedProfileFingerprint !== "string" || !FINGERPRINT_PATTERN.test(body.expectedProfileFingerprint)) {
      send(res, 422, { error: "invalid_partner_profile_review", requestId });
      return true;
    }
    const result = await decidePartnerProfileReview(sourceReviewPool, {
      organizationId: reviewMatch[1], reviewer: principal.subject,
      decision: body.decision, note: body.note,
      expectedProfileFingerprint: body.expectedProfileFingerprint,
      idempotencyKey, requestId
    });
    send(res, 200, { data: result, requestId });
    return true;
  }
  send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
  return true;
}
