import test from "node:test";
import assert from "node:assert/strict";
import { handleComplianceAssessment } from "../src/api/domains/compliance/handlers.js";

function response() {
  return {
    statusCode: null,
    body: null,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(value) { this.body = JSON.parse(value); }
  };
}
function context(overrides = {}) {
  return {
    req: { method: "POST", headers: { "content-type": "application/json; charset=utf-8" } },
    res: response(),
    url: new URL("http://localhost/api/compliance/assess"),
    requestId: "req-compliance-1",
    async readJson(_req, limit) { assert.equal(limit, 16_384); return { proposal: "sample" }; },
    assessGrantCompliance() { return { ok: true, score: 0.9, findings: [] }; },
    ...overrides
  };
}

test("compliance assessment handler preserves successful response envelope", async () => {
  const c = context();
  assert.equal(await handleComplianceAssessment(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: { ok: true, score: 0.9, findings: [] }, requestId: "req-compliance-1" });
});

test("compliance assessment handler requires application/json", async () => {
  const c = context({ req: { method: "POST", headers: { "content-type": "text/plain" } } });
  assert.equal(await handleComplianceAssessment(c), true);
  assert.equal(c.res.statusCode, 415);
  assert.deepEqual(c.res.body, { error: "application_json_required", requestId: "req-compliance-1" });
});

test("compliance assessment handler preserves validation failure details", async () => {
  const errors = [{ field: "proposal", code: "required" }];
  const c = context({ assessGrantCompliance: () => ({ ok: false, errors }) });
  assert.equal(await handleComplianceAssessment(c), true);
  assert.equal(c.res.statusCode, 422);
  assert.deepEqual(c.res.body, { error: "validation_failed", details: errors, requestId: "req-compliance-1" });
});

test("compliance assessment handler ignores unrelated routes and methods", async () => {
  assert.equal(await handleComplianceAssessment(context({ url: new URL("http://localhost/api/compliance/summary") })), false);
  assert.equal(await handleComplianceAssessment(context({ req: { method: "GET", headers: { "content-type": "application/json" } } })), false);
});
