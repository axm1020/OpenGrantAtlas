import test from "node:test";
import assert from "node:assert/strict";
import { handleFunderEngagements } from "../src/api/domains/funders/engagement-handlers.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const candidateId = "223e4567-e89b-42d3-a456-426614174000";
const key = "323e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-funder", principal: { subject: "funder-user" }, organizationId: "tenant-funder",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }

test("funder engagement listing is tenant-scoped and pagination bounded", async () => {
  let args; const res = response();
  await handleFunderEngagements({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/funder-engagements?limit=900&offset=-2"),
    postgresStore: { async listFunderEngagements(...values) { args = values; return { data: [] }; } }
  });
  assert.equal(res.status, 200);
  assert.deepEqual(args, ["funder-user", "tenant-funder", { limit: 100, offset: 0 }]);
});

test("engagement creation validates candidate identity and immutable snapshot digest", async () => {
  const body = { candidateOwnerOrganizationId: id, candidateId, candidateVersion: 2, candidateSnapshotSha256: "a".repeat(64) };
  const store = { async createFunderEngagement(...args) { this.args = args; return { id, replayed: false }; } };
  const res = response(); context.body = body;
  await handleFunderEngagements({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
    res, url: new URL("http://local/api/funder-engagements"), postgresStore: store
  });
  assert.equal(context.bodyLimit, 4096); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["funder-user", "tenant-funder", body, key, "req-funder"]);
});

test("engagement transitions map all supported route actions and preserve replay status", async () => {
  const cases = [
    ["withdraw-interest", "interest_withdrawn"],
    ["request-due-diligence", "due_diligence_requested"],
    ["submit-due-diligence", "due_diligence_submitted"],
    ["issue-indicative-terms", "indicative_terms_issued"],
    ["close", "closed"]
  ];
  const calls = [];
  const store = { async transitionFunderEngagement(...args) { calls.push(args); return { replayed: true }; } };
  for (const [route] of cases) {
    const res = response(); context.body = { note: "A documented lifecycle transition" };
    await handleFunderEngagements({
      ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
      res, url: new URL("http://local/api/funder-engagements/" + id + "/" + route), postgresStore: store
    });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(calls.map(args => args[3]), cases.map(([, action]) => action));
  assert.equal(calls[0][0], "funder-user"); assert.equal(calls[0][1], "tenant-funder");
});

test("invalid JSON and malformed engagement payloads are rejected", async () => {
  const url = new URL("http://local/api/funder-engagements");
  let res = response();
  await handleFunderEngagements({
    ...context, req: { method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key } },
    res, url, postgresStore: {}
  });
  assert.equal(res.status, 415);
  res = response(); context.body = { candidateOwnerOrganizationId: id, candidateId, candidateVersion: 0, candidateSnapshotSha256: "bad" };
  await handleFunderEngagements({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
    res, url, postgresStore: {}
  });
  assert.equal(res.status, 422);
});

test("unrelated routes and unsupported methods fall through", async () => {
  for (const [method, path] of [["PATCH", "/api/funder-engagements"], ["GET", "/api/other"]]) {
    assert.equal(await handleFunderEngagements({
      ...context, req: { method, headers: {} }, res: response(),
      url: new URL("http://local" + path), postgresStore: {}
    }), false);
  }
});
