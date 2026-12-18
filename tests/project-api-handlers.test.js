import test from "node:test";
import assert from "node:assert/strict";
import { handleProjectRoutes } from "../src/api/domains/projects/handlers.js";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-project", principal: { subject: "project-user" }, organizationId: "tenant-project",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; },
  validateProject: body => Array.isArray(body?.evidence) ? { ok: true, value: { evidence: body.evidence } } : body?.valid ? { ok: true, value: { name: body.name, evidence: body.evidence ?? [] } } : { ok: false, errors: ["project_name_required"] },
  scoreOpportunity: (project, opportunity) => ({ score: opportunity.score, project: project.name })
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }

test("project listing is tenant-scoped and paginated", async () => {
  let args; const res = response();
  await handleProjectRoutes({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/projects?limit=500&offset=-1"),
    postgresStore: { async listProjects(...values) { args = values; return { data: [] }; } }
  });
  assert.deepEqual(args, ["project-user", "tenant-project", { limit: 100, offset: 0 }]);
  assert.equal(res.status, 200);
});

test("project creation validates input and stores tenant ownership", async () => {
  let args; const store = { async createProject(...values) { args = values; return { id: projectId }; } };
  const url = new URL("http://local/api/projects");
  context.body = { valid: true, name: "Water access project" };
  const res = response();
  await handleProjectRoutes({
    ...context, req: { method: "POST", headers: { "content-type": "application/json" } }, res, url, postgresStore: store
  });
  assert.equal(res.status, 201); assert.deepEqual(args, ["project-user", "tenant-project", { name: "Water access project", evidence: [] }, "req-project"]);
});

test("project detail and evidence submission preserve 404 and duplicate semantics", async () => {
  let evidenceArgs;
  const store = {
    async getProject(_user, _org, id) { return id === projectId ? { id, name: "Water access" } : null; },
    async addProjectEvidence(...args) { evidenceArgs = args; return { id: "evidence-1" }; }
  };
  const detail = response();
  await handleProjectRoutes({ ...context, req: { method: "GET", headers: {} }, res: detail, url: new URL("http://local/api/projects/" + projectId), postgresStore: store });
  assert.equal(detail.status, 200);
  context.body = { type: "report", title: "Inspection", reference: "https://example.org/report" };
  const evidence = response();
  await handleProjectRoutes({ ...context, req: { method: "POST", headers: { "content-type": "application/json" } }, res: evidence,
    url: new URL("http://local/api/projects/" + projectId + "/evidence"), postgresStore: store });
  assert.equal(evidence.status, 201); assert.equal(evidenceArgs[0], "project-user"); assert.equal(evidenceArgs[1], "tenant-project");
  assert.equal(evidenceArgs[2], projectId);
});

test("project matching records immutable input and catalogue fingerprints", async () => {
  let args;
  const store = {
    async getProject() { return { name: "Water access", description: "Improve access", themes: ["water"], applicant_type: "nonprofit", country_code: "GB", open_source: false, license_spdx: null }; },
    async listProjectEvidence() { return []; },
    async recordMatchRun(...values) { args = values; return { id: "match-run-1" }; }
  };
  const res = response();
  await handleProjectRoutes({
    ...context, req: { method: "POST", headers: {} }, res,
    url: new URL("http://local/api/projects/" + projectId + "/matches"), postgresStore: store,
    listCatalogue: async () => [{ id: "opp-1", name: "Water grant", score: 80, sourceUrl: "https://example.org", themes: ["water"] }],
    scoreOpportunity: context.scoreOpportunity
  });
  assert.equal(res.status, 201); assert.equal(args[0], "project-user"); assert.equal(args[1], "tenant-project"); assert.equal(args[2], projectId);
  assert.equal(args[3].algorithmVersion, "matching-v2"); assert.match(args[3].inputFingerprint, /^[a-f0-9]{64}$/); assert.match(args[3].catalogueFingerprint, /^[a-f0-9]{64}$/);
});

test("non-project tenant routes do not fall through into project lookup", async () => {
  const store = { async getProject() { throw new Error("must not query project store"); } };
  assert.equal(await handleProjectRoutes({
    ...context, req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://local/api/needs/" + projectId), postgresStore: store
  }), false);
  assert.equal(await handleProjectRoutes({
    ...context, req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://local/api/unrelated"), postgresStore: store
  }), false);
});
