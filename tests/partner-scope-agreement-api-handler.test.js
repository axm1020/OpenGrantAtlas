import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerScopeAgreements } from "../src/api/domains/partners/scope-agreement-handlers.js";

const invitationId = "123e4567-e89b-42d3-a456-426614174000";
const proposalId = "223e4567-e89b-42d3-a456-426614174000";
const agreementId = "323e4567-e89b-42d3-a456-426614174000";
const key = "423e4567-e89b-42d3-a456-426614174000";
const context = {
  requestId: "req-scope", principal: { subject: "partner-user" }, organizationId: "tenant-partner",
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } }; }
function post(path, body, store) {
  context.body = body; const res = response();
  return handlePartnerScopeAgreements({
    ...context, req: { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key } },
    res, url: new URL("http://local" + path), postgresStore: store
  }).then(handled => ({ handled, res }));
}

test("scope proposal listing is tenant-scoped", async () => {
  let args; const res = response();
  await handlePartnerScopeAgreements({
    ...context, req: { method: "GET", headers: {} }, res,
    url: new URL("http://local/api/partner-invitations/" + invitationId + "/scope-proposals"),
    postgresStore: { async listOpportunityPartnerScopeProposals(...values) { args = values; return { data: [] }; } }
  });
  assert.equal(res.status, 200); assert.deepEqual(args, ["partner-user", "tenant-partner", invitationId]);
});

test("scope proposal creation validates snapshot, rationale and expiry", async () => {
  let args;
  const body = { scopeSnapshot: { workPackages: ["field delivery"] }, rationale: "The proposed work package assigns a measurable delivery responsibility.", expiresAt: "2027-02-01T00:00:00Z" };
  const store = { async createOpportunityPartnerScopeProposal(...values) { args = values; return { id: proposalId, replayed: false }; } };
  const { res } = await post("/api/partner-invitations/" + invitationId + "/scope-proposals", body, store);
  assert.equal(context.bodyLimit, 32000); assert.equal(res.status, 201);
  assert.equal(args[0], "partner-user"); assert.equal(args[1], "tenant-partner"); assert.equal(args[2], invitationId);
  assert.deepEqual(args[3], { scopeSnapshot: body.scopeSnapshot, rationale: body.rationale, expiresAt: body.expiresAt });
});

test("proposal acceptance requires conflict disposition and mitigation evidence", async () => {
  const path = "/api/partner-scope-proposals/" + proposalId + "/accept";
  const store = { async transitionOpportunityPartnerScopeProposal(...args) { this.args = args; return { replayed: false }; } };
  let { res } = await post(path, { conflictStatus: "mitigated", mitigationPlan: "Independent review and recusal controls are applied." }, store);
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 201);
  assert.equal(store.args[3], "accepted");
  ({ res } = await post(path, { conflictStatus: "mitigated", mitigationPlan: "short" }, store));
  assert.equal(res.status, 422);
});

test("scope agreement creation binds invitation and accepted proposal", async () => {
  let args;
  const store = { async createOpportunityPartnerScopeAgreement(...values) { args = values; return { id: agreementId, created: true, replayed: false }; } };
  const { res } = await post("/api/partner-invitations/" + invitationId + "/scope-agreement", { proposalId }, store);
  assert.equal(context.bodyLimit, 8192); assert.equal(res.status, 201);
  assert.deepEqual(args, ["partner-user", "tenant-partner", { invitationId, proposalId }, key, "req-scope"]);
});

test("agreement approvals and revocation map to ordered lifecycle events", async () => {
  const calls = [];
  const store = { async transitionOpportunityPartnerScopeAgreement(...args) { calls.push(args); return { replayed: true }; } };
  for (const [route, action] of [["approve-originator", "originator_approved"], ["approve-partner", "partner_approved"], ["revoke", "revoked"]]) {
    const { res } = await post("/api/scope-agreements/" + agreementId + "/" + route, { reason: "Governance decision recorded" }, store);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(calls.map(args => args[3]), ["originator_approved", "partner_approved", "revoked"]);
  assert.equal(calls[0][0], "partner-user"); assert.equal(calls[0][1], "tenant-partner");
});

test("invalid requests and unrelated routes are rejected or fall through", async () => {
  let res = response();
  await handlePartnerScopeAgreements({
    ...context, req: { method: "POST", headers: { "content-type": "text/plain", "idempotency-key": key } },
    res, url: new URL("http://local/api/partner-invitations/" + invitationId + "/scope-agreement"), postgresStore: {}
  });
  assert.equal(res.status, 415);
  assert.equal(await handlePartnerScopeAgreements({
    ...context, req: { method: "GET", headers: {} }, res: response(),
    url: new URL("http://local/api/unrelated"), postgresStore: {}
  }), false);
});
