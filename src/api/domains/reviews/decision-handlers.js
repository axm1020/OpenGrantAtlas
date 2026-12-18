import { send } from "../../http.js";

const SIGNAL_REVIEW_PATTERN = /^\/api\/signal-candidates\/([0-9a-f-]{36})\/review$/i;
const IDEMPOTENCY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handleReviewDecisions({
  req, res, url, requestId, sourceReviewPool, principal, readJson,
  decideOpportunitySignal, decideSourceReview
}) {
  const signalMatch = url.pathname.match(SIGNAL_REVIEW_PATTERN);
  if (req.method === "POST" && signalMatch) {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId }); return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId }); return true;
    }
    const body = await readJson(req, 8_192);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || !["verified", "disputed", "rejected"].includes(body.decision)
      || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000) {
      send(res, 422, { error: "invalid_signal_review", requestId }); return true;
    }
    try {
      const result = await decideOpportunitySignal(sourceReviewPool, {
        candidateId: signalMatch[1], reviewer: principal.subject,
        decision: body.decision, normalizedValue: body.normalizedValue,
        note: body.note, idempotencyKey
      });
      send(res, 200, { data: result, requestId });
    } catch (error) {
      if (error instanceof TypeError) {
        send(res, 422, { error: "invalid_signal_normalization", requestId }); return true;
      }
      throw error;
    }
    return true;
  }
  const reviewParts = url.pathname.split("/").filter(Boolean);
  if (req.method === "POST" && reviewParts.length === 4 &&
      reviewParts[0] === "api" && reviewParts[1] === "source-reviews" && reviewParts[3] === "decision") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId }); return true;
    }
    const opportunityId = decodeURIComponent(reviewParts[2]);
    const body = await readJson(req, 8_192);
    if (typeof body.expectedSnapshotId !== "string") {
      send(res, 400, { error: "expected_source_snapshot_required", requestId }); return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string") {
      send(res, 400, { error: "idempotency_key_required", requestId }); return true;
    }
    const result = await decideSourceReview(sourceReviewPool, {
      opportunityId, reviewer: principal.subject, decision: body.decision,
      notes: body.notes, expectedSnapshotId: body.expectedSnapshotId, idempotencyKey
    });
    send(res, 200, { data: result, requestId }); return true;
  }
  return false;
}
