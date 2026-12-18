import test from "node:test";
import assert from "node:assert/strict";
import { handleNeedEvidenceReview } from "../src/api/domains/needs/handlers.js";

const evidenceId = "123e4567-e89b-42d3-a456-426614174000";
const requestId = "req-need-review-1";
const idempotencyKey = "123e4567-e89b-42d3-a456-426614174001";

function response() {
  return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(value) { this.body = JSON.parse(value); } };
}
function context(overrides = {}) {
  return {
    req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://localhost/api/need-evidence/review-queue?limit=25&offset=10"),
    requestId, sourceReviewPool: {}, verifyAccessToken: {},
    sourceReviewerSubjects: new Set(["reviewer-1"]),
    async authenticateBearer() { return { subject: "reviewer-1" }; },
    isSourceReviewer(subject, subjects) { return subjects.has(subject); },
    queryInteger(value, fallback) { return value == null ? fallback : Number(value); },
    async readJson(_req, limit) { assert.equal(limit, 8192); return { decision: "verified", note: "Evidence checked." }; },
    async listNeedEvidenceReviewQueue(_pool, options) { return { data: [], count: 0, options }; },
    async decideNeedEvidence(_pool, input) { return { id: input.evidenceId, decision: input.decision }; },
    ...overrides
  };
}

test("need evidence review queue authenticates reviewer and preserves pagination envelope", async () => {
  const c = context();
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: [], count: 0, options: { limit: 25, offset: 10 }, requestId });
});
test("need evidence review rejects missing authentication", async () => {
  const c = context({ authenticateBearer: async () => null });
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 401);
  assert.equal(c.res.headers["www-authenticate"], 'Bearer realm="opengrant-atlas"');
});
test("need evidence review enforces reviewer authorization", async () => {
  const c = context({ isSourceReviewer: () => false });
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 403);
  assert.equal(c.res.body.error, "source_reviewer_access_required");
});
test("need evidence review reports unavailable curator storage before authentication", async () => {
  const c = context({ sourceReviewPool: null, authenticateBearer: async () => { throw new Error("must not authenticate"); } });
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 503);
  assert.equal(c.res.body.error, "curator_storage_not_configured");
});
test("need evidence review PATCH validates content type, idempotency and body", async () => {
  const url = new URL(`http://localhost/api/need-evidence/${evidenceId}/review`);
  const noJson = context({ url, req: { method: "PATCH", headers: { "idempotency-key": idempotencyKey } } });
  assert.equal(await handleNeedEvidenceReview(noJson), true);
  assert.equal(noJson.res.statusCode, 415);
  const noKey = context({ url, req: { method: "PATCH", headers: { "content-type": "application/json" } } });
  assert.equal(await handleNeedEvidenceReview(noKey), true);
  assert.equal(noKey.res.statusCode, 400);
  const invalidBody = context({ url, req: { method: "PATCH", headers: { "content-type": "application/json", "idempotency-key": idempotencyKey } }, readJson: async () => ({ decision: "unknown", note: "" }) });
  assert.equal(await handleNeedEvidenceReview(invalidBody), true);
  assert.equal(invalidBody.res.statusCode, 422);
});
test("need evidence review PATCH preserves decision payload and response envelope", async () => {
  const url = new URL(`http://localhost/api/need-evidence/${evidenceId}/review`);
  let received;
  const c = context({ url, req: { method: "PATCH", headers: { "content-type": "application/json", "idempotency-key": idempotencyKey } }, async decideNeedEvidence(_pool, input) { received = input; return { evidenceId, decision: input.decision }; } });
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(received, { evidenceId, reviewer: "reviewer-1", decision: "verified", note: "Evidence checked.", idempotencyKey });
  assert.deepEqual(c.res.body, { data: { evidenceId, decision: "verified" }, requestId });
});
test("need evidence review ignores unrelated routes and returns method errors for matched routes", async () => {
  assert.equal(await handleNeedEvidenceReview(context({ url: new URL("http://localhost/api/need-evidence") })), false);
  const c = context({ req: { method: "POST", headers: {} } });
  assert.equal(await handleNeedEvidenceReview(c), true);
  assert.equal(c.res.statusCode, 405);
  assert.equal(c.res.headers.allow, "GET, PATCH");
});
