import { queryInteger, send } from "../../http.js";

export async function handleOpportunityPartnerInvitations({
  req, res, url, requestId, postgresStore, principal, organizationId, queryInteger: parseInteger = queryInteger, readJson
}) {
  const respond = (...args) => { send(...args); return true; };
const candidatePartnerInvitation = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/partner-invitations$/i);
if (candidatePartnerInvitation && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 64_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.partnerOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.partnerOrganizationId)
    || !body.scopeSnapshot || typeof body.scopeSnapshot !== "object" || Array.isArray(body.scopeSnapshot)
    || Buffer.byteLength(JSON.stringify(body.scopeSnapshot), "utf8") > 20_000
    || !body.dueDiligenceSnapshot || typeof body.dueDiligenceSnapshot !== "object" || Array.isArray(body.dueDiligenceSnapshot)
    || Buffer.byteLength(JSON.stringify(body.dueDiligenceSnapshot), "utf8") > 30_000
    || typeof body.message !== "string" || body.message.trim().length < 20 || body.message.length > 2_000
    || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))
    || !["no_known_conflict", "mitigated"].includes(body.dueDiligenceSnapshot.conflictReview)
    || (body.dueDiligenceSnapshot.conflictReview === "mitigated" && (typeof body.dueDiligenceSnapshot.mitigationPlan !== "string" || body.dueDiligenceSnapshot.mitigationPlan.trim().length < 20 || body.dueDiligenceSnapshot.mitigationPlan.length > 2_000))) return respond(res, 422, { error: "invalid_opportunity_partner_invitation", requestId });
  const data = await postgresStore.createOpportunityPartnerInvitation(principal.subject, organizationId, {
    candidateId: candidatePartnerInvitation[1], partnerOrganizationId: body.partnerOrganizationId,
    scopeSnapshot: body.scopeSnapshot, dueDiligenceSnapshot: body.dueDiligenceSnapshot,
    message: body.message.trim(), expiresAt: body.expiresAt
  }, idempotencyKey, requestId);
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
if (url.pathname === "/api/partner-invitations" && req.method === "GET") {
  const page = await postgresStore.listOpportunityPartnerInvitations(principal.subject, organizationId, {
    limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
    offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
  });
  return respond(res, 200, { ...page, requestId });
}
const partnerInvitationTransition = url.pathname.match(/^\/api\/partner-invitations\/([0-9a-f-]{36})\/(respond|confirm|withdraw)$/i);
if (partnerInvitationTransition && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 8_192);
  const operation = partnerInvitationTransition[2];
  const action = operation === "respond" ? body?.action : operation === "confirm" ? "confirmed" : "withdrawn";
  if (!body || typeof body !== "object" || Array.isArray(body)
    || !["accepted", "declined", "confirmed", "withdrawn"].includes(action)
    || (operation === "respond" && !["accepted", "declined"].includes(action))
    || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1_000))
    || (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(body.conflictStatus)
      || (body.conflictStatus === "mitigated" && (typeof body.mitigationPlan !== "string" || body.mitigationPlan.trim().length < 20 || body.mitigationPlan.length > 2_000))))) return respond(res, 422, { error: "invalid_opportunity_partner_invitation_transition", requestId });
  const data = await postgresStore.transitionOpportunityPartnerInvitation(
    principal.subject, organizationId, partnerInvitationTransition[1], action,
    { reason: body.reason, responseSnapshot: action === "accepted" ? { conflictStatus: body.conflictStatus, mitigationPlan: body.mitigationPlan ?? null } : {} },
    idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}

  return false;
}
