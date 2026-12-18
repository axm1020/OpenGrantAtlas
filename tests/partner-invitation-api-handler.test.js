import test from "node:test";
import assert from "node:assert/strict";
import { handleOpportunityPartnerInvitations } from "../src/api/domains/partners/invitation-handlers.js";

const candidateId = "123e4567-e89b-42d3-a456-426614174000";
const invitationId = "223e4567-e89b-42d3-a456-426614174000";
const partnerId = "323e4567-e89b-42d3-a456-426614174000";
const key = "423e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-invitation", principal: { subject: "originator-user" }, organizationId: "tenant-originator",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }
function post(path, body, store) {
  context.body = body; const res = response();
  return handleOpportunityPartnerInvitations({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
    res, url: new URL("http://local" + path), postgresStore: store
  }).then(handled => ({ handled, res }));
}

test("invitation creation binds candidate, recipient, scope and due diligence snapshots", async () => {
  let args;
  const body = {
    partnerOrganizationId: partnerId, scopeSnapshot: { workPackage: "field delivery" },
    dueDiligenceSnapshot: { conflictReview: "no_known_conflict" },
    message: "Please join the delivery coalition for this verified need.", expiresAt: "2027-03-01T00:00:00Z"
  };
  const store = { async createOpportunityPartnerInvitation(...values) { args = values; return { id: invitationId, replayed: false }; } };
  const { res } = await post("/api/opportunity-candidates/" + candidateId + "/partner-invitations", body, store);
  assert.equal(context.bodyLimit, 64000); assert.equal(res.status, 201);
  assert.deepEqual(args, ["originator-user", "tenant-originator", {
    candidateId, partnerOrganizationId: partnerId, scopeSnapshot: body.scopeSnapshot,
    dueDiligenceSnapshot: body.dueDiligenceSnapshot, message: body.message, expiresAt: body.expiresAt
  }, key, "req-invitation"]);
});

test("invitation inbox is tenant-scoped and pagination bounded", async () => {
  let args; const res = response();
  await handleOpportunityPartnerInvitations({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/partner-invitations?limit=500&offset=-5"),
    postgresStore: { async listOpportunityPartnerInvitations(...values) { args = values; return { data: [] }; } }
  });
  assert.equal(res.status, 200);
  assert.deepEqual(args, ["originator-user", "tenant-originator", { limit: 100, offset: 0 }]);
});

test("recipient response and originator transitions map actions and preserve replay status", async () => {
  const calls = [];
  const store = { async transitionOpportunityPartnerInvitation(...args) { calls.push(args); return { replayed: true }; } };
  for (const [route, body] of [
    ["respond", { action: "accepted", conflictStatus: "no_known_conflict" }],
    ["respond", { action: "declined", reason: "Capacity unavailable" }],
    ["confirm", {}],
    ["withdraw", {}]
  ]) {
    const { res } = await post("/api/partner-invitations/" + invitationId + "/" + route, body, store);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(calls.map(args => args[3]), ["accepted", "declined", "confirmed", "withdrawn"]);
  assert.equal(calls[0][0], "originator-user"); assert.equal(calls[0][1], "tenant-originator");
});

test("accepted invitation requires conflict declaration and mitigation plan when needed", async () => {
  const path = "/api/partner-invitations/" + invitationId + "/respond";
  const store = { async transitionOpportunityPartnerInvitation() { return { replayed: false }; } };
  let { res } = await post(path, { action: "accepted", conflictStatus: "mitigated", mitigationPlan: "Independent oversight and recusal controls are documented." }, store);
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 201);
  ({ res } = await post(path, { action: "accepted", conflictStatus: "mitigated", mitigationPlan: "short" }, store));
  assert.equal(res.status, 422);
});

test("unsupported methods and unrelated paths fall through", async () => {
  for (const [method, path] of [["PATCH", "/api/partner-invitations"], ["GET", "/api/unrelated"]]) {
    assert.equal(await handleOpportunityPartnerInvitations({
      ...context, req: { method, headers: {} }, res: response(),
      url: new URL("http://local" + path), postgresStore: {}
    }), false);
  }
});
