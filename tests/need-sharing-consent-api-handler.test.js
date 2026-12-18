import test from "node:test";
import assert from "node:assert/strict";
import { handleNeedSharingConsents } from "../src/api/domains/needs/sharing-consent-handlers.js";

const needId = "123e4567-e89b-42d3-a456-426614174000";
const key = "523e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-1", principal: { subject: "principal-1" }, organizationId: "org-1",
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() {
  return { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
}

test("sharing consent listing is scoped to the authenticated tenant", async () => {
  const res = response(); let args;
  assert.equal(await handleNeedSharingConsents({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL(`http://local/api/needs/${needId}/sharing-consents`),
    postgresStore: { async listNeedSharingConsents(...values) { args = values; return [{ id: "consent-1" }]; } }
  }), true);
  assert.deepEqual(args, ["principal-1", "org-1", needId]);
  assert.equal(res.status, 200); assert.equal(res.body.requestId, "req-1");
});

test("grant requires JSON, UUID idempotency, bounded body and valid consent fields", async () => {
  const store = { async grantNeedSharingConsent(...args) { this.args = args; return { id: "consent-1", replayed: false }; } };
  const url = new URL(`http://local/api/needs/${needId}/sharing-consents`);
  let res = response();
  assert.equal(await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "content-type": "text/plain" } }, res, url, postgresStore: store }), true);
  assert.equal(res.status, 415);
  res = response();
  assert.equal(await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "bad" } }, res, url, postgresStore: store }), true);
  assert.equal(res.status, 400);
  context.body = { sharingScope: "consortium", purpose: "A sufficiently detailed purpose for sharing", expiresAt: "2030-01-01T00:00:00.000Z", audienceOrganizationIds: ["org-2"] };
  res = response();
  assert.equal(await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store }), true);
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["principal-1", "org-1", needId, context.body, key, "req-1"]);
});

test("invalid public audience and short purpose are rejected; replay returns 200", async () => {
  const url = new URL(`http://local/api/needs/${needId}/sharing-consents`);
  const store = { async grantNeedSharingConsent() { return { replayed: true }; } };
  for (const body of [
    { sharingScope: "public", purpose: "This purpose is long enough", expiresAt: "2030-01-01T00:00:00Z", audienceOrganizationIds: ["org-2"] },
    { sharingScope: "public", purpose: "short", expiresAt: "2030-01-01T00:00:00Z" },
    { sharingScope: "public", purpose: "This purpose is long enough", expiresAt: "not-a-date" }
  ]) {
    context.body = body; const res = response();
    await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
    assert.equal(res.status, 422);
  }
  context.body = { sharingScope: "public", purpose: "This purpose is long enough", expiresAt: "2030-01-01T00:00:00Z" };
  const res = response();
  await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res, url, postgresStore: store });
  assert.equal(res.status, 200);
});

test("consortium and public revocation dispatch normalized scope and require idempotency", async () => {
  const calls = [];
  const store = { async revokeNeedSharingConsent(...args) { calls.push(args); return { revoked: true }; } };
  for (const scope of ["consortium", "public"]) {
    const res = response();
    await handleNeedSharingConsents({ ...context, req: { method: "POST", headers: { "idempotency-key": key } }, res,
      url: new URL(`http://local/api/needs/${needId}/sharing-consents/${scope}/revoke`), postgresStore: store });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(calls, [
    ["principal-1", "org-1", needId, "consortium", key, "req-1"],
    ["principal-1", "org-1", needId, "public", key, "req-1"]
  ]);
});

test("wrong methods and unrelated or malformed paths fall through", async () => {
  for (const [method, path] of [
    ["PATCH", `/api/needs/${needId}/sharing-consents`],
    ["GET", "/api/needs/not-a-uuid/sharing-consents"],
    ["GET", "/api/other"]
  ]) {
    assert.equal(await handleNeedSharingConsents({ ...context, req: { method, headers: {} }, res: response(),
      url: new URL(`http://local${path}`), postgresStore: {} }), false);
  }
});
