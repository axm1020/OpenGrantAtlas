import { send } from "../../http.js";

export async function handlePartnerScopeAgreements({
  req, res, url, requestId, postgresStore, principal, organizationId, readJson
}) {
  const respond = (...args) => { send(...args); return true; };
const candidateScopeProposal = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/scope-proposals$/i);
if (candidateScopeProposal && req.method === "GET") {
  const page = await postgresStore.listOpportunityPartnerScopeProposals(
    principal.subject, organizationId, candidateScopeProposal[1]
  );
  return respond(res, 200, { ...page, requestId });
}
if (candidateScopeProposal && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 32_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || !body.scopeSnapshot || typeof body.scopeSnapshot !== "object" || Array.isArray(body.scopeSnapshot)
    || Buffer.byteLength(JSON.stringify(body.scopeSnapshot), "utf8") > 20_000
    || typeof body.rationale !== "string" || body.rationale.trim().length < 20 || body.rationale.length > 2_000
    || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))) {
    return respond(res, 422, { error: "invalid_partner_scope_proposal", requestId });
  }
  const data = await postgresStore.createOpportunityPartnerScopeProposal(
    principal.subject, organizationId, candidateScopeProposal[1], {
      scopeSnapshot: body.scopeSnapshot, rationale: body.rationale.trim(), expiresAt: body.expiresAt
    }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const scopeProposalTransition = url.pathname.match(/^\/api\/partner-scope-proposals\/([0-9a-f-]{36})\/(counter|accept|decline|withdraw)$/i);
if (scopeProposalTransition && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 8_192);
  const action = ({ counter: "countered", accept: "accepted", decline: "declined", withdraw: "withdrawn" })[scopeProposalTransition[2]];
  if (!body || typeof body !== "object" || Array.isArray(body)
    || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))
    || (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(body.conflictStatus)
      || (body.conflictStatus === "mitigated" && (typeof body.mitigationPlan !== "string"
        || body.mitigationPlan.trim().length < 20 || body.mitigationPlan.length > 2_000))))) {
    return respond(res, 422, { error: "invalid_partner_scope_proposal_transition", requestId });
  }
  const data = await postgresStore.transitionOpportunityPartnerScopeProposal(
    principal.subject, organizationId, scopeProposalTransition[1], action, {
      reason: body.reason,
      responseSnapshot: action === "accepted"
        ? { conflictStatus: body.conflictStatus, mitigationPlan: body.mitigationPlan ?? null } : {}
    }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const scopeAgreement = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/scope-agreement$/i);
if (scopeAgreement && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 8_192);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.proposalId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.proposalId)) {
    return respond(res, 422, { error: "invalid_partner_scope_agreement", requestId });
  }
  const data = await postgresStore.createOpportunityPartnerScopeAgreement(
    principal.subject, organizationId, { invitationId: scopeAgreement[1], proposalId: body.proposalId },
    idempotencyKey, requestId
  );
  return respond(res, data.created === false || data.replayed ? 200 : 201, { data, requestId });
}
const scopeAgreementTransition = url.pathname.match(/^\/api\/scope-agreements\/([0-9a-f-]{36})\/(approve-originator|approve-partner|revoke)$/i);
if (scopeAgreementTransition && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 8_192);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))) {
    return respond(res, 422, { error: "invalid_scope_agreement_transition", requestId });
  }
  const action = ({
    "approve-originator": "originator_approved",
    "approve-partner": "partner_approved",
    revoke: "revoked"
  })[scopeAgreementTransition[2]];
  const data = await postgresStore.transitionOpportunityPartnerScopeAgreement(
    principal.subject, organizationId, scopeAgreementTransition[1], action,
    { reason: body.reason }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
        
  return false;
}
