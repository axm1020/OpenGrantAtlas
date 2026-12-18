import test from "node:test";
import assert from "node:assert/strict";
import { handleCoalitionExecution } from "../src/api/domains/execution/handlers.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const secondId = "223e4567-e89b-42d3-a456-426614174000";
const key = "323e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-execution", principal: { subject: "actor-user" }, organizationId: "tenant-1",
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }
function post(path, body, store) {
  context.body = body; const res = response();
  return handleCoalitionExecution({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
    res, url: new URL("http://local" + path), postgresStore: store
  }).then(handled => ({ handled, res }));
}

test("execution workspace listing is tenant-scoped", async () => {
  let args; const res = response();
  await handleCoalitionExecution({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/coalition-execution-workspaces"),
    postgresStore: { async listCoalitionExecutionWorkspaces(...values) { args = values; return { data: [] }; } }
  });
  assert.equal(res.status, 200); assert.deepEqual(args, ["actor-user", "tenant-1"]);
});

test("milestone creation validates accountable party and acceptance criteria", async () => {
  const store = { async createCoalitionExecutionMilestone(...args) { this.args = args; return { id, replayed: false }; } };
  const body = { title: "Deliver water access", description: "Complete the verified infrastructure work package.", responsibleOrganizationId: secondId, acceptanceCriteria: ["Independent site inspection"] };
  const { res } = await post("/api/coalition-execution-workspaces/" + id + "/milestones", body, store);
  assert.equal(context.bodyLimit, 24000); assert.equal(res.status, 201);
  assert.equal(store.args[0], "actor-user"); assert.equal(store.args[1], "tenant-1"); assert.equal(store.args[2], id);
  assert.deepEqual(store.args[3], { title: body.title, description: body.description, responsibleOrganizationId: secondId, targetDate: null, acceptanceCriteria: body.acceptanceCriteria });
});

test("milestone transitions map lifecycle action and preserve replay semantics", async () => {
  let args;
  const store = { async transitionCoalitionExecutionMilestone(...values) { args = values; return { replayed: true }; } };
  const { res } = await post("/api/coalition-execution-milestones/" + id + "/submit", { note: "Evidence package is ready for review" }, store);
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 200);
  assert.deepEqual(args, ["actor-user", "tenant-1", id, "submitted", { note: "Evidence package is ready for review" }, key, "req-execution"]);
});

test("evidence submission binds workspace, content digest and optional milestone", async () => {
  let args;
  const body = { milestoneId: secondId, evidenceType: "inspection", title: "Site inspection", description: "Independent inspection report", sourceUrl: "https://example.org/report", contentSha256: "a".repeat(64), metricSnapshot: { households: 40 } };
  const store = { async submitCoalitionExecutionEvidence(...values) { args = values; return { replayed: false }; } };
  const { res } = await post("/api/coalition-execution-workspaces/" + id + "/evidence", body, store);
  assert.equal(context.bodyLimit, 32000); assert.equal(res.status, 201);
  assert.equal(args[0], "actor-user"); assert.equal(args[1], "tenant-1"); assert.equal(args[2], id);
  assert.deepEqual(args[3], body);
});

test("outcome reporting binds evidence and metric snapshot", async () => {
  let args;
  const body = { evidenceId: secondId, metricCode: "households_served", metricName: "Households served", value: 40, unit: "households", measurementMethod: "verified count", measurementPeriodStart: "2027-01-01", measurementPeriodEnd: "2027-03-31" };
  const store = { async reportCoalitionExecutionOutcome(...values) { args = values; return { replayed: false }; } };
  const { res } = await post("/api/coalition-execution-workspaces/" + id + "/outcomes", body, store);
  assert.equal(context.bodyLimit, 16384); assert.equal(res.status, 201);
  assert.equal(args[0], "actor-user"); assert.equal(args[1], "tenant-1"); assert.equal(args[2], id); assert.equal(args[3], secondId);
});

test("evaluator authorization requires independence declaration and conflict disclosure", async () => {
  let args;
  const body = { evaluatorOrganizationId: secondId, action: "authorized", independenceDeclaration: "The evaluator has no financial or operational relationship with the delivery partners.", conflictDisclosure: { declared: false } };
  const store = { async recordCoalitionExecutionEvaluatorAuthorization(...values) { args = values; return { replayed: false }; } };
  const { res } = await post("/api/coalition-execution-workspaces/" + id + "/evaluator-authorizations", body, store);
  assert.equal(context.bodyLimit, 12000); assert.equal(res.status, 201);
  assert.equal(args[0], "actor-user"); assert.equal(args[1], "tenant-1"); assert.equal(args[2], id);
});

test("independent verification validates evidence digests and workspace binding", async () => {
  let args;
  const body = { outcomeId: secondId, evidenceId: id, decision: "verified", evidenceSha256: "b".repeat(64), appointmentSnapshotSha256: "c".repeat(64) };
  const store = { async recordCoalitionExecutionIndependentVerification(...values) { args = values; return { replayed: false }; } };
  const { res } = await post("/api/coalition-execution-workspaces/" + id + "/independent-verifications", body, store);
  assert.equal(context.bodyLimit, 16000); assert.equal(res.status, 201);
  assert.deepEqual(args[2], { ...body, workspaceId: id });
});

test("invalid JSON and unrelated routes are rejected or fall through", async () => {
  const res = response();
  await handleCoalitionExecution({
    ...context, req: { method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key } },
    res, url: new URL("http://local/api/coalition-execution-workspaces/" + id + "/evidence"), postgresStore: {}
  });
  assert.equal(res.status, 415);
  assert.equal(await handleCoalitionExecution({
    ...context, req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://local/api/unrelated"), postgresStore: {}
  }), false);
});
