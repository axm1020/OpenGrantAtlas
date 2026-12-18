import test from "node:test";
import assert from "node:assert/strict";
import { handleSourceReviewReads } from "../src/api/domains/reviews/read-handlers.js";

const requestId = "req-source-review-read-1";
function response() {
  return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(value) { this.body = JSON.parse(value); } };
}
function context(overrides = {}) {
  return {
    req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://localhost/api/source-reviews?limit=20&offset=5&reason=missing"),
    requestId, sourceReviewPool: {},
    queryInteger(value, fallback) { return value == null ? fallback : Number(value); },
    async getSourceReviewSummary() { return { pending: 2 }; },
    async getSourceReviewSnapshot(_pool, opportunityId, snapshotId) { return { opportunityId, snapshotId }; },
    async listSourceReviewHistory(_pool, id, options) { return { opportunityId: id, data: [], options }; },
    async listSourceReviewQueue(_pool, options) { return [{ id: "op-1", options }]; },
    async countSourceReviewQueue(_pool, filters) { return filters.reason ? 1 : 0; },
    async listOpportunitySignalReviewQueue(_pool, options) { return { data: [], count: 0, options }; },
    async listOpportunitySignalReviewHistory(_pool, id, options) { return { candidateId: id, data: [], options }; },
    ...overrides
  };
}
test("source review queue preserves filters, pagination and response envelope", async () => {
  const c = context();
  assert.equal(await handleSourceReviewReads(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.equal(c.res.body.count, 1);
  assert.equal(c.res.body.limit, 20);
  assert.equal(c.res.body.offset, 5);
  assert.equal(c.res.body.filters.reason, "missing");
  assert.equal(c.res.body.hasMore, false);
});
test("source review summary and snapshot retain response envelopes", async () => {
  const summary = context({ url: new URL("http://localhost/api/source-reviews/summary") });
  assert.equal(await handleSourceReviewReads(summary), true);
  assert.deepEqual(summary.res.body, { data: { pending: 2 }, requestId });
  const snapshot = context({ url: new URL("http://localhost/api/source-reviews/op-1/snapshots/snap-1") });
  assert.equal(await handleSourceReviewReads(snapshot), true);
  assert.deepEqual(snapshot.res.body, { data: { opportunityId: "op-1", snapshotId: "snap-1" }, requestId });
});
test("source and signal histories preserve identifiers and bounded pagination", async () => {
  const source = context({ url: new URL("http://localhost/api/source-reviews/op-1/history?limit=10") });
  assert.equal(await handleSourceReviewReads(source), true);
  assert.equal(source.res.body.options.limit, 10);
  const signal = context({ url: new URL("http://localhost/api/signal-candidates/123e4567-e89b-42d3-a456-426614174000/history") });
  assert.equal(await handleSourceReviewReads(signal), true);
  assert.equal(signal.res.body.candidateId, "123e4567-e89b-42d3-a456-426614174000");
});
test("source and signal queues map invalid filters to stable client errors", async () => {
  const source = context({ listSourceReviewQueue: async () => { throw new TypeError("bad filter"); } });
  assert.equal(await handleSourceReviewReads(source), true);
  assert.equal(source.res.statusCode, 400);
  assert.equal(source.res.body.error, "invalid_source_review_filter");
  const signal = context({ url: new URL("http://localhost/api/signal-review-queue"), listOpportunitySignalReviewQueue: async () => { throw new TypeError("bad field"); } });
  assert.equal(await handleSourceReviewReads(signal), true);
  assert.equal(signal.res.statusCode, 400);
  assert.equal(signal.res.body.error, "invalid_signal_review_filter");
});
test("source review read handler ignores unrelated routes", async () => {
  assert.equal(await handleSourceReviewReads(context({ url: new URL("http://localhost/api/other") })), false);
});
