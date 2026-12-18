import test from "node:test";
import assert from "node:assert/strict";
import { handleReviewDecisions } from "../src/api/domains/reviews/decision-handlers.js";

const requestId = "request-123";
const candidateId = "123e4567-e89b-42d3-a456-426614174000";
const idempotencyKey = "123e4567-e89b-42d3-a456-426614174001";
const pool = {};
const principal = { subject: "reviewer-1" };

function setup({ method = "POST", path, headers = {}, body = {}, decideOpportunitySignal, decideSourceReview } = {}) {
  const res = { status: null, payload: null, headers: null,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(payload) { this.payload = JSON.parse(payload); } };
  const req = { method, headers: { "content-type": "application/json", ...headers } };
  return { req, res, url: new URL(path, "http://localhost"), requestId, sourceReviewPool: pool,
    principal, readJson: async (_req, limit) => { assert.equal(limit, 8192); return body; },
    decideOpportunitySignal: decideOpportunitySignal ?? (async () => ({ accepted: true })),
    decideSourceReview: decideSourceReview ?? (async () => ({ accepted: true })) };
}

test("signal decision dispatches validated payload and preserves response envelope", async () => {
  let received;
  const args = setup({ path: `/api/signal-candidates/${candidateId}/review`,
    headers: { "idempotency-key": idempotencyKey },
    body: { decision: "verified", normalizedValue: { amount: 12 }, note: "Checked" },
    decideOpportunitySignal: async (...values) => { received = values; return { id: "decision-1" }; } });
  assert.equal(await handleReviewDecisions(args), true);
  assert.equal(received[0], pool);
  assert.deepEqual(received[1], { candidateId, reviewer: principal.subject, decision: "verified",
    normalizedValue: { amount: 12 }, note: "Checked", idempotencyKey });
  assert.equal(args.res.status, 200);
  assert.deepEqual(args.res.payload, { data: { id: "decision-1" }, requestId });
});

test("signal decision rejects missing JSON, invalid idempotency and invalid body", async () => {
  for (const config of [
    { headers: { "content-type": "text/plain", "idempotency-key": idempotencyKey }, expected: 415 },
    { headers: {}, expected: 400 },
    { headers: { "idempotency-key": "bad" }, expected: 400 },
    { headers: { "idempotency-key": idempotencyKey }, body: { decision: "unknown", note: "x" }, expected: 422 },
    { headers: { "idempotency-key": idempotencyKey }, body: { decision: "verified", note: " " }, expected: 422 }
  ]) {
    const args = setup({ path: `/api/signal-candidates/${candidateId}/review`, ...config });
    assert.equal(await handleReviewDecisions(args), true);
    assert.equal(args.res.status, config.expected);
  }
});

test("signal normalization TypeError maps to 422", async () => {
  const args = setup({ path: `/api/signal-candidates/${candidateId}/review`,
    headers: { "idempotency-key": idempotencyKey }, body: { decision: "verified", note: "Checked" },
    decideOpportunitySignal: async () => { throw new TypeError("invalid"); } });
  await handleReviewDecisions(args);
  assert.equal(args.res.status, 422);
  assert.equal(args.res.payload.error, "invalid_signal_normalization");
});

test("source review decision preserves snapshot, reviewer, notes and idempotency", async () => {
  let received;
  const args = setup({ path: "/api/source-reviews/opportunity%2F42/decision",
    headers: { "idempotency-key": "source-key" },
    body: { expectedSnapshotId: "snapshot-7", decision: "approve", notes: "Evidence checked" },
    decideSourceReview: async (...values) => { received = values; return { id: "source-decision" }; } });
  assert.equal(await handleReviewDecisions(args), true);
  assert.equal(received[0], pool);
  assert.deepEqual(received[1], { opportunityId: "opportunity/42", reviewer: principal.subject,
    decision: "approve", notes: "Evidence checked", expectedSnapshotId: "snapshot-7", idempotencyKey: "source-key" });
  assert.equal(args.res.status, 200);
  assert.deepEqual(args.res.payload, { data: { id: "source-decision" }, requestId });
});

test("source review validates JSON, expected snapshot and idempotency", async () => {
  for (const config of [
    { headers: { "content-type": "text/plain", "idempotency-key": "key" }, body: {}, expected: 415 },
    { headers: { "idempotency-key": "key" }, body: {}, expected: 400 },
    { headers: {}, body: { expectedSnapshotId: "snapshot" }, expected: 400 }
  ]) {
    const args = setup({ path: "/api/source-reviews/opportunity-1/decision", ...config });
    assert.equal(await handleReviewDecisions(args), true);
    assert.equal(args.res.status, config.expected);
  }
});

test("unrelated routes and unsupported methods fall through", async () => {
  assert.equal(await handleReviewDecisions(setup({ path: "/api/source-reviews" })), false);
  assert.equal(await handleReviewDecisions(setup({ method: "GET", path: `/api/signal-candidates/${candidateId}/review` })), false);
});
