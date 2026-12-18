import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerProfileReview } from "../src/api/domains/partners/handlers.js";

const organizationId = "123e4567-e89b-42d3-a456-426614174000";
const idempotencyKey = "123e4567-e89b-42d3-a456-426614174001";
const fingerprint = "a".repeat(64);
const requestId = "req-partner-review-1";

function response() {
  return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(value) { this.body = JSON.parse(value); } };
}
function context(overrides = {}) {
  return {
    req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://localhost/api/partner-review-queue?limit=20&offset=5"),
    requestId, sourceReviewPool: {}, principal: { subject: "reviewer-1" },
    queryInteger(value, fallback) { return value == null ? fallback : Number(value); },
    async readJson(_req, limit) { assert.equal(limit, 8192); return { decision: "verified", note: "Profile checked.", expectedProfileFingerprint: fingerprint }; },
    async listPartnerProfileReviewQueue(_pool, options) { return { data: [], count: 0, options }; },
    async listPartnerProfileVerificationHistory(_pool, id, options) { return { organizationId: id, data: [], count: 0, options }; },
    async decidePartnerProfileReview(_pool, input) { return { organizationId: input.organizationId, decision: input.decision }; },
    ...overrides
  };
}

test("partner review queue preserves pagination and response envelope", async () => {
  const c = context();
  assert.equal(await handlePartnerProfileReview(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: [], count: 0, options: { limit: 20, offset: 5 }, requestId });
});

test("partner verification history uses the matched organization and pagination", async () => {
  const url = new URL(`http://localhost/api/partner-profiles/${organizationId}/verification-history?limit=10`);
  const c = context({ url });
  assert.equal(await handlePartnerProfileReview(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { organizationId, data: [], count: 0, options: { limit: 10, offset: 0 }, requestId });
});

test("partner profile review validates content type and idempotency key", async () => {
  const url = new URL(`http://localhost/api/partner-profiles/${organizationId}/review`);
  const noJson = context({ url, req: { method: "POST", headers: {} } });
  assert.equal(await handlePartnerProfileReview(noJson), true);
  assert.equal(noJson.res.statusCode, 415);
  const noKey = context({ url, req: { method: "POST", headers: { "content-type": "application/json" } } });
  assert.equal(await handlePartnerProfileReview(noKey), true);
  assert.equal(noKey.res.statusCode, 400);
});

test("partner profile review validates decision, note and fingerprint", async () => {
  const url = new URL(`http://localhost/api/partner-profiles/${organizationId}/review`);
  const c = context({ url, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": idempotencyKey } }, readJson: async () => ({ decision: "verified", note: "ok", expectedProfileFingerprint: "invalid" }) });
  assert.equal(await handlePartnerProfileReview(c), true);
  assert.equal(c.res.statusCode, 422);
  assert.equal(c.res.body.error, "invalid_partner_profile_review");
});

test("partner profile review preserves reviewer identity and successful response", async () => {
  const url = new URL(`http://localhost/api/partner-profiles/${organizationId}/review`);
  let received;
  const c = context({
    url, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": idempotencyKey } },
    async decidePartnerProfileReview(_pool, input) { received = input; return { status: "verified" }; }
  });
  assert.equal(await handlePartnerProfileReview(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(received, { organizationId, reviewer: "reviewer-1", decision: "verified", note: "Profile checked.", expectedProfileFingerprint: fingerprint, idempotencyKey, requestId });
  assert.deepEqual(c.res.body, { data: { status: "verified" }, requestId });
});

test("partner profile review ignores unrelated routes and rejects unsupported methods", async () => {
  assert.equal(await handlePartnerProfileReview(context({ url: new URL("http://localhost/api/partner-profile") })), false);
  const c = context({ req: { method: "PATCH", headers: {} } });
  assert.equal(await handlePartnerProfileReview(c), true);
  assert.equal(c.res.statusCode, 405);
  assert.equal(c.res.headers.allow, "GET, POST");
});
