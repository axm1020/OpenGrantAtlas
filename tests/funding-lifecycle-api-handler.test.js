import test from "node:test";
import assert from "node:assert/strict";
import { handleFundingLifecycle } from "../src/api/domains/funding/lifecycle-handlers.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const secondId = "223e4567-e89b-42d3-a456-426614174000";
const key = "323e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-funding", principal: { subject: "funder-user" }, organizationId: "tenant-funder",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (request, limit) => { request.limit = limit; return request.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }
const post = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", "idempotency-key": key, ...headers }, body });

test("funder engagement listing is tenant-scoped and paginated", async () => {
  let args; const res = response();
  await handleFundingLifecycle({ ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/funder-engagements?limit=900&offset=-2"),
    postgresStore: { async listFunderEngagements(...values) { args = values; return { data: [] }; } } });
  assert.equal(res.status, 200);
  assert.deepEqual(args, ["funder-user", "tenant-funder", { limit: 100, offset: 0 }]);
});

test("funder engagement creation validates snapshot and preserves replay status", async () => {
  const store = { async createFunderEngagement(...args) { this.args = args; return { replayed: true }; } };
  context.body = { candidateOwnerOrganizationId: id, candidateId: secondId, candidateVersion: 2, candidateSnapshotSha256: "a".repeat(64) };
  const res = response();
  await handleFundingLifecycle({ ...context, req: post(context.body), res, url: new URL("http://local/api/funder-engagements"), postgresStore: store });
  assert.equal(request.limit, 4096); assert.equal(res.status, 200);
  assert.equal(store.args[0], "funder-user"); assert.equal(store.args[1], "tenant-funder");
});

test("engagement transitions map action and pass bounded payload", async () => {
  const store = { async transitionFunderEngagement(...args) { this.args = args; return { replayed: false }; } };
  context.body = { note: "Reviewed the supporting information", details: { dueDiligence: "requested" } };
  const res = response();
  await handleFundingLifecycle({ ...context, req: post(), res,
    url: new URL(`http://local/api/funder-engagements/${id}/request-due-diligence`), postgresStore: store });
  assert.equal(request.limit, 16384); assert.equal(res.status, 201);
  assert.equal(store.args[3], "due_diligence_requested");
});

test("commitment creation validates amount currency and terms snapshot", async () => {
  const store = { async createFundingCommitment(...args) { this.args = args; return { replayed: false }; } };
  context.body = { engagementId: id, amount: 12500, currency: "EUR", termsSnapshot: { conditions: ["milestones"] } };
  const res = response();
  await handleFundingLifecycle({ ...context, req: post(context.body), res, url: new URL("http://local/api/funding-commitments"), postgresStore: store });
  assert.equal(request.limit, 24000); assert.equal(res.status, 201);
  assert.equal(store.args[0], "funder-user"); assert.equal(store.args[1], "tenant-funder");
});

test("commitment transitions and disbursement schedules preserve tenant and idempotency", async () => {
  const calls = [];
  const store = {
    async transitionFundingCommitment(...args) { calls.push(["commitment", ...args]); return { replayed: false }; },
    async createFundingDisbursement(...args) { calls.push(["disbursement", ...args]); return { replayed: false }; },
    async transitionFundingDisbursement(...args) { calls.push(["paid", ...args]); return { replayed: false }; }
  };
  context.body = { agreementReference: "AG-1" };
  let res = response();
  await handleFundingLifecycle({ ...context, req: post(), res,
    url: new URL(`http://local/api/funding-commitments/${id}/confirm-agreement`), postgresStore: store });
  assert.equal(res.status, 201);
  context.body = { installmentNumber: 1, amount: 5000, currency: "EUR", scheduledDate: "2027-01-15" };
  res = response();
  await handleFundingLifecycle({ ...context, req: post(), res,
    url: new URL(`http://local/api/funding-commitments/${id}/disbursements`), postgresStore: store });
  assert.equal(res.status, 201);
  context.body = { paymentReference: "provider-ref-1" };
  res = response();
  await handleFundingLifecycle({ ...context, req: post(), res,
    url: new URL(`http://local/api/funding-disbursements/${secondId}/paid`), postgresStore: store });
  assert.equal(res.status, 201);
  assert.equal(calls[0][1], "funder-user"); assert.equal(calls[0][2], "tenant-funder");
  assert.equal(calls[0][4], "agreement_confirmed");
  assert.equal(calls[1][3].commitmentId, id);
  assert.equal(calls[2][4], "paid");
});

test("invalid requests and unrelated routes fail safely or fall through", async () => {
  let res = response();
  await handleFundingLifecycle({ ...context, req: { method: "POST", headers: { "content-type": "text/plain" } }, res,
    url: new URL("http://local/api/funding-commitments"), postgresStore: {} });
  assert.equal(res.status, 415);
  for (const [method, path] of [["PATCH", "/api/funder-engagements"], ["GET", "/api/other"]]) {
    assert.equal(await handleFundingLifecycle({ ...context, req: { method, headers: {} }, res: response(),
      url: new URL(`http://local${path}`), postgresStore: {} }), false);
  }
});
