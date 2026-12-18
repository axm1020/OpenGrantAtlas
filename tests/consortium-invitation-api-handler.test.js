import test from "node:test";
import assert from "node:assert/strict";
import { handleNeedConsortiumInvitations } from "../src/api/domains/needs/consortium-invitation-handlers.js";

const needId = "123e4567-e89b-42d3-a456-426614174000";
const invitationId = "223e4567-e89b-42d3-a456-426614174000";
const consentId = "323e4567-e89b-42d3-a456-426614174000";
const recipientId = "423e4567-e89b-42d3-a456-426614174000";
const key = "523e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-1", principal: { subject: "principal-1" }, organizationId: "org-1",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() {
  return { status: 0, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
}

test("incoming invitation inbox is tenant scoped and paginated", async () => {
  const res = response(); let args;
  const handled = await handleNeedConsortiumInvitations({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/consortium-invitations?limit=500&offset=-1"),
    postgresStore: { async listIncomingNeedConsortiumInvitations(...values) { args = values; return [{ id: invitationId }]; } }
  });
  assert.equal(handled, true); assert.equal(res.status, 200);
  assert.deepEqual(args, ["principal-1", "org-1", { limit: 100, offset: 0 }]);
  assert.deepEqual(res.body.data, [{ id: invitationId }]); assert.equal(res.body.requestId, "req-1");
});

test("need invitation creation validates JSON, idempotency, consent and recipient", async () => {
  const store = { async inviteNeedConsortiumPartner(...args) { this.args = args; return { id: invitationId, replayed: false }; } };
  let res = response();
  assert.equal(await handleNeedConsortiumInvitations({
    ...context, req: { method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key } }, res,
    url: new URL(`http://local/api/needs/${needId}/consortium-invitations`), postgresStore: store
  }), true);
  assert.equal(res.status, 415);
  res = response();
  assert.equal(await handleNeedConsortiumInvitations({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "bad" } }, res,
    url: new URL(`http://local/api/needs/${needId}/consortium-invitations`), postgresStore: store
  }), true);
  assert.equal(res.status, 400);
  context.body = { consentEventId: consentId, recipientOrganizationId: recipientId };
  res = response();
  assert.equal(await handleNeedConsortiumInvitations({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } }, res,
    url: new URL(`http://local/api/needs/${needId}/consortium-invitations`), postgresStore: store
  }), true);
  assert.equal(context.bodyLimit, 4096); assert.equal(res.status, 201);
  assert.deepEqual(store.args, ["principal-1", "org-1", needId, consentId, recipientId, key, "req-1"]);
});

test("accept and decline responses plus originator revocation preserve scoped store calls", async () => {
  const calls = [];
  const store = {
    async respondToNeedConsortiumInvitation(...args) { calls.push(["respond", ...args]); return { status: args[3] }; },
    async revokeNeedConsortiumInvitation(...args) { calls.push(["revoke", ...args]); return { revoked: true }; }
  };
  for (const [action, expected] of [["accept", "accepted"], ["decline", "declined"]]) {
    const res = response();
    assert.equal(await handleNeedConsortiumInvitations({
      ...context, req: { method: "POST", headers: { "idempotency-key": key } }, res,
      url: new URL(`http://local/api/consortium-invitations/${invitationId}/${action}`), postgresStore: store
    }), true);
    assert.equal(res.status, 200); assert.equal(res.body.data.status, expected);
  }
  const res = response();
  assert.equal(await handleNeedConsortiumInvitations({
    ...context, req: { method: "POST", headers: { "idempotency-key": key } }, res,
    url: new URL(`http://local/api/needs/${needId}/consortium-invitations/${invitationId}/revoke`), postgresStore: store
  }), true);
  assert.deepEqual(calls, [
    ["respond", "principal-1", "org-1", invitationId, "accepted", key, "req-1"],
    ["respond", "principal-1", "org-1", invitationId, "declined", key, "req-1"],
    ["revoke", "principal-1", "org-1", needId, invitationId, key, "req-1"]
  ]);
});

test("invalid identifiers, wrong methods and unrelated paths fall through", async () => {
  const store = {};
  for (const [method, path] of [
    ["GET", "/api/needs/not-a-uuid/consortium-invitations"],
    ["PATCH", `/api/needs/${needId}/consortium-invitations`],
    ["GET", "/api/other"]
  ]) {
    assert.equal(await handleNeedConsortiumInvitations({
      ...context, req: { method, headers: {} }, res: response(),
      url: new URL(`http://local${path}`), postgresStore: store
    }), false);
  }
});
