import test from "node:test";
import assert from "node:assert/strict";
import { handleComplianceWorkflow } from "../src/api/domains/compliance/workflow-handlers.js";

const assessmentId = "123e4567-e89b-42d3-a456-426614174000";
const taskId = "223e4567-e89b-42d3-a456-426614174000";
const evidenceId = "323e4567-e89b-42d3-a456-426614174000";
const key = "423e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-compliance", principal: { subject: "compliance-user" }, organizationId: "tenant-compliance",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; },
  assessGrantCompliance: body => body?.valid ? { ok: true, score: 90, errors: [] } : { ok: false, errors: ["invalid_assessment"] }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }

test("compliance summary and assessment list are tenant-scoped", async () => {
  let summaryArgs, listArgs;
  let res = response();
  await handleComplianceWorkflow({
    ...context, req: { method: "GET", headers: {} }, res, url: new URL("http://local/api/compliance/summary"),
    postgresStore: { async getComplianceOperationsSummary(...args) { summaryArgs = args; return { total: 4 }; } }
  });
  assert.equal(res.status, 200); assert.deepEqual(summaryArgs, ["compliance-user", "tenant-compliance"]);
  res = response();
  await handleComplianceWorkflow({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/compliance/assessments?limit=900&offset=-1"),
    postgresStore: { async listComplianceAssessments(...args) { listArgs = args; return { data: [] }; } }
  });
  assert.deepEqual(listArgs, ["compliance-user", "tenant-compliance", { limit: 100, offset: 0 }]);
  assert.equal(res.status, 200);
});

test("assessment creation enforces JSON, idempotency and assessment validation", async () => {
  const store = { async createComplianceAssessment(...args) { this.args = args; return { id: assessmentId }; } };
  const url = new URL("http://local/api/compliance/assessments");
  let res = response();
  await handleComplianceWorkflow({ ...context, req: { method: "POST", headers: { "content-type": "text/plain" } }, res, url, postgresStore: store });
  assert.equal(res.status, 415);
  res = response(); context.body = { valid: false };
  await handleComplianceWorkflow({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 16384); assert.equal(res.status, 422);
  res = response(); context.body = { valid: true, jurisdiction: "GB", actor: "organization", projectId: null };
  await handleComplianceWorkflow({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(res.status, 201); assert.equal(store.args[0], "compliance-user"); assert.equal(store.args[1], "tenant-compliance");
});

test("task evidence linking validates UUID and preserves task binding", async () => {
  let args; const url = new URL("http://local/api/compliance/assessments/" + assessmentId + "/tasks/" + taskId + "/evidence");
  const store = { async linkComplianceTaskEvidence(...values) { args = values; return { linked: true }; } };
  context.body = { evidenceId }; const res = response();
  await handleComplianceWorkflow({ ...context, req: { method: "POST", headers: { "content-type": "application/json" } }, res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 4096); assert.equal(res.status, 201);
  assert.deepEqual(args, ["compliance-user", "tenant-compliance", assessmentId, taskId, evidenceId, "req-compliance"]);
});

test("evidence review validates decision and preserves reviewer context", async () => {
  let args; const store = { async reviewComplianceTaskEvidence(...values) { args = values; return { reviewed: true }; } };
  context.body = { reviewStatus: "accepted", reviewNote: "Evidence verified against the source." };
  const res = response();
  await handleComplianceWorkflow({
    ...context, req: { method: "PATCH", headers: { "content-type": "application/json" } }, res,
    url: new URL("http://local/api/compliance/evidence/" + evidenceId + "/review"), postgresStore: store
  });
  assert.equal(res.status, 200); assert.deepEqual(args, ["compliance-user", "tenant-compliance", evidenceId, context.body, "req-compliance"]);
});

test("task status update validates optimistic version and not-applicable approval", async () => {
  let args; const store = { async updateComplianceTask(...values) { args = values; return { version: 2 }; } };
  const url = new URL("http://local/api/compliance/assessments/" + assessmentId + "/tasks/" + taskId + "/status");
  context.body = { status: "complete", expectedVersion: 1, owner: "  Reviewer  " };
  const res = response();
  await handleComplianceWorkflow({ ...context, req: { method: "PATCH", headers: { "content-type": "application/json" } }, res, url, postgresStore: store });
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 200);
  assert.deepEqual(args.slice(0, 4), ["compliance-user", "tenant-compliance", assessmentId, taskId]);
  assert.equal(args[4].owner, "Reviewer");
  context.body = { status: "not_applicable", expectedVersion: 1 };
  const invalid = response();
  await handleComplianceWorkflow({ ...context, req: { method: "PATCH", headers: { "content-type": "application/json" } }, res: invalid, url, postgresStore: store });
  assert.equal(invalid.status, 422); assert.ok(invalid.body.details.includes("reviewer_approval_required"));
});

test("assessment detail and unrelated paths preserve not-found and fallthrough behavior", async () => {
  const res = response();
  await handleComplianceWorkflow({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/compliance/assessments/" + assessmentId),
    postgresStore: { async getComplianceAssessment() { return null; } }
  });
  assert.equal(res.status, 404);
  assert.equal(await handleComplianceWorkflow({
    ...context, req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://local/api/unrelated"), postgresStore: {}
  }), false);
});
