import { queryInteger, send } from "../../http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONFLICT_TYPES = ["financial_interest", "ownership_or_control", "family_or_personal", "employment_or_governance", "prior_contract", "competitive_interest", "other"];
const DISPOSITIONS = ["declared", "mitigated", "recused", "cleared"];

export async function handlePartnerNetworkAndConflicts({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger: parseInteger = queryInteger, readJson }) {
  if (url.pathname === "/api/partners/discoverable" && req.method === "GET") {
    const boundedFilter = (key, max) => {
      const value = url.searchParams.get(key) || "";
      return value.length <= max ? value.trim() : null;
    };
    const sector = boundedFilter("sector", 80);
    const geography = boundedFilter("geography", 80);
    const capability = boundedFilter("capability", 100);
    if (sector === null || geography === null || capability === null) {
      send(res, 400, { error: "invalid_partner_filter", requestId });
      return true;
    }
    const data = await postgresStore.listDiscoverablePartnerProfiles(principal.subject, organizationId, {
      limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
      sector, geography: geography.toUpperCase(), capability
    });
    send(res, 200, { ...data, requestId });
    return true;
  }

  if (url.pathname !== "/api/partner-conflicts") return false;

  if (req.method === "GET") {
    const counterpartyOrganizationId = url.searchParams.get("counterpartyOrganizationId") || null;
    const data = await postgresStore.listPartnerConflictDisclosures(principal.subject, organizationId, {
      counterpartyOrganizationId,
      limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { data, requestId });
    return true;
  }

  if (req.method !== "POST") return false;
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
    send(res, 415, { error: "application_json_required", requestId });
    return true;
  }
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !UUID.test(idempotencyKey)) {
    send(res, 400, { error: "valid_idempotency_key_required", requestId });
    return true;
  }
  const body = await readJson(req, 8_192);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.counterpartyOrganizationId !== "string" || !UUID.test(body.counterpartyOrganizationId)
    || !CONFLICT_TYPES.includes(body.conflictType)
    || typeof body.relationshipDescription !== "string" || body.relationshipDescription.trim().length < 20 || body.relationshipDescription.length > 2_000
    || !DISPOSITIONS.includes(body.disposition)
    || (body.validUntil !== undefined && body.validUntil !== null && (typeof body.validUntil !== "string" || !Number.isFinite(Date.parse(body.validUntil))))) {
    send(res, 422, { error: "invalid_partner_conflict_disclosure", requestId });
    return true;
  }
  const data = await postgresStore.createPartnerConflictDisclosure(principal.subject, organizationId, {
    counterpartyOrganizationId: body.counterpartyOrganizationId,
    conflictType: body.conflictType,
    relationshipDescription: body.relationshipDescription.trim(),
    disposition: body.disposition,
    validUntil: body.validUntil || null
  }, idempotencyKey, requestId);
  send(res, data.replayed ? 200 : 201, { data, requestId });
  return true;
}
