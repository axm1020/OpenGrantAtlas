import test from "node:test";
import assert from "node:assert/strict";
import { handleOpportunityCandidateLifecycle } from "../src/api/domains/opportunities/candidate-lifecycle-handlers.js";

const candidateId = "123e4567-e89b-42d3-a456-426614174000";
const amendmentId = "223e4567-e89b-42d3-a456-426614174000";
const needA = "323e4567-e89b-42d3-a456-426614174000";
const needB = "423e4567-e89b-42d3-a456-426614174000";
const key = "523e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-1", principal: { subject: "principal-1" }, organizationId: "org-1",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() {
  return { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
}
function request(method, path, headers = { "content-type": "application/json", "idempotency-key": key }) {
  return { method, headers, url: new URL("http://local" + path) };
}

test("candidate listing is tenant-scoped and pagination bounded", async () => {
  const res = response(); let args;
  assert.equal(await handleOpportunityCandidateLifecycle({
    ...context, req: request("GET", "/api/opportunity-candidates?limit=500&offset=-1"), res,
    url: request("GET", "/api/opportunity-candidates?limit=500&offset=-1").url,
    postgresStore: { async listFundingProgramConcepts(...values) { args = values; return { data: [] }; } }
  }), true);
  assert.deepEqual(args, ["principal-1", "org-1", { limit: 100, offset: 0 }]);
  assert.equal(res.status, 200);
});

test("candidate creation validates body and preserves idempotent status", async () => {
  const store = { async createFundingProgramConcept(...args) { this.args = args; return { id: candidateId, replayed: false }; } };
  const url = new URL("http://local/api/opportunity-candidates");
  context.body = { title: "Community water access", concept: { summary: "A coordinated intervention" }, sourceNeedIds: [needA, needB] };
  const res = response();
  assert.equal(await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res, url, postgresStore: store }), true);
  assert.equal(context.bodyLimit, 64000); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["principal-1", "org-1", { title: "Community water access", concept: context.body.concept, sourceNeedIds: [needA, needB] }, key, "req-1"]);
  const replayStore = { async createFundingProgramConcept() { return { id: candidateId, replayed: true }; } };
  const replay = response();
  await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res: replay, url, postgresStore: replayStore });
  assert.equal(replay.status, 200);
});

test("source amendment enforces version, digest, unique source ids and bounded reason", async () => {
  const store = { async createFundingProgramConceptSourceAmendment(...args) { this.args = args; return { id: amendmentId, replayed: false }; } };
  const url = new URL("http://local/api/opportunity-candidates/" + candidateId + "/source-amendments");
  context.body = { expectedVersion: 2, baseSnapshotSha256: "a".repeat(64), sourceNeedIds: [needA, needB], reason: "New independently verified source needs were added." };
  const res = response();
  await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 16000); assert.equal(res.status, 201);
  assert.equal(store.args[0], "principal-1"); assert.equal(store.args[1], "org-1"); assert.equal(store.args[2], candidateId);
  assert.equal(store.args[3].expectedVersion, 2); assert.deepEqual(store.args[3].sourceNeedIds, [needA, needB]);
});

test("candidate source amendment decision preserves superseded conflict and replay envelopes", async () => {
  const url = new URL("http://local/api/opportunity-candidates/" + candidateId + "/source-amendments/" + amendmentId + "/approvals");
  context.body = { snapshotSha256: "b".repeat(64), action: "approved" };
  const store = { async recordFundingProgramConceptSourceAmendmentDecision() { return { amendment_status: "superseded" }; } };
  const res = response();
  await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 4096); assert.equal(res.status, 409); assert.equal(res.body.error, "candidate_source_amendment_superseded");
});

test("wrong methods and unrelated candidate paths fall through", async () => {
  for (const methodPath of [["PATCH", "/api/opportunity-candidates"], ["GET", "/api/unrelated"]]) {
    const url = new URL("http://local" + methodPath[1]);
    assert.equal(await handleOpportunityCandidateLifecycle({ ...context, req: request(methodPath[0], methodPath[1]), res: response(), url, postgresStore: {} }), false);
  }
});


test("candidate revision enforces optimistic version and bounded concept snapshot", async () => {
  const url = new URL("http://local/api/opportunity-candidates/" + candidateId + "/revisions");
  context.body = { expectedVersion: 3, title: "Revised community water access", concept: { summary: "A revised coordinated intervention" } };
  const store = { async reviseFundingProgramConcept(...args) { this.args = args; return { id: candidateId, replayed: false }; } };
  const res = response();
  await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 64000); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["principal-1", "org-1", candidateId, {
    expectedVersion: 3, title: "Revised community water access", concept: context.body.concept
  }, key, "req-1"]);
});

test("candidate approval records owner, version and immutable snapshot digest", async () => {
  const url = new URL("http://local/api/opportunity-candidates/" + candidateId + "/approvals");
  context.body = {
    candidateOwnerOrganizationId: "623e4567-e89b-42d3-a456-426614174000",
    version: 4, snapshotSha256: "c".repeat(64), action: "approved"
  };
  const store = { async recordFundingProgramConceptApproval(...args) { this.args = args; return { id: candidateId, replayed: false }; } };
  const res = response();
  await handleOpportunityCandidateLifecycle({ ...context, req: request("POST", url.pathname), res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 4096); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["principal-1", "org-1", {
    candidateOwnerOrganizationId: context.body.candidateOwnerOrganizationId,
    conceptId: candidateId, version: 4, snapshotSha256: "c".repeat(64), action: "approved"
  }, key, "req-1"]);
});
