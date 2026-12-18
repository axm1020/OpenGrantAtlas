import test from "node:test";
import assert from "node:assert/strict";
import { handleNeedSubmission } from "../src/api/domains/needs/submission-handlers.js";

const needId = "123e4567-e89b-42d3-a456-426614174000";
const key = "223e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-need", principal: { subject: "need-owner" }, organizationId: "tenant-need",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; },
  validateNeedSubmission: body => body?.valid ? { ok: true, value: { title: body.title.trim() } } : { ok: false, errors: ["title_required"] },
  assessNeedReadiness: (need, options) => ({ score: 82, evaluatedAt: options.now.toISOString(), title: need.title })
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }

test("need listing is tenant-scoped, paginated and enriched with readiness", async () => {
  let args; const res = response();
  await handleNeedSubmission({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/needs?limit=500&offset=-1"),
    postgresStore: { async listUnfundedNeeds(...values) { args = values; return { data: [{ id: needId, title: "Water access", problem_statement: "Access gap", category: "water", geographies: ["Region"], requested_capabilities: ["engineering"], urgency: "high", beneficiary_estimate: "100", budget_currency: null, evidence: [] }], total: 1 }; } }
  });
  assert.deepEqual(args, ["need-owner", "tenant-need", { limit: 100, offset: 0 }]);
  assert.equal(res.status, 200); assert.equal(res.body.data[0].readiness.score, 82);
  assert.equal(res.body.data[0].readiness.title, "Water access");
});

test("need submission requires JSON, validates bounded body and preserves idempotent response", async () => {
  let args;
  const store = { async createUnfundedNeed(...values) { args = values; return { id: needId, replayed: false }; } };
  const url = new URL("http://local/api/needs");
  let res = response();
  await handleNeedSubmission({ ...context, req: { method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(res.status, 415);
  res = response(); context.body = { valid: false };
  await handleNeedSubmission({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 16384); assert.equal(res.status, 422);
  res = response(); context.body = { valid: true, title: "  Water access  " };
  await handleNeedSubmission({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(res.status, 201); assert.deepEqual(args, ["need-owner", "tenant-need", { title: "Water access" }, key, "req-need"]);
});

test("replayed need submissions return the established 200 status", async () => {
  context.body = { valid: true, title: "Food security" };
  const res = response();
  await handleNeedSubmission({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res,
    url: new URL("http://local/api/needs"), postgresStore: { async createUnfundedNeed() { return { id: needId, replayed: true }; } }
  });
  assert.equal(res.status, 200);
});

test("unsupported methods and unrelated paths fall through", async () => {
  for (const [method, path] of [["PATCH", "/api/needs"], ["GET", "/api/unrelated"]]) {
    assert.equal(await handleNeedSubmission({
      ...context, req: { method, headers: {} }, res: response(), url: new URL("http://local" + path), postgresStore: {}
    }), false);
  }
});
