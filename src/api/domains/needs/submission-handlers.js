import { queryInteger, send } from "../../http.js";

export async function handleNeedSubmission({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson, validateNeedSubmission, assessNeedReadiness
}) {
  const respond = (...args) => { send(...args); return true; };
if (url.pathname === "/api/needs" && req.method === "GET") {
  const page = await postgresStore.listUnfundedNeeds(principal.subject, organizationId, {
    limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
    offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
  });
  const now = new Date();
  const data = page.data.map(need => ({
    ...need,
    readiness: assessNeedReadiness({
      id: need.id,
      organizationId,
      title: need.title,
      problemStatement: need.problem_statement,
      category: need.category,
      geographies: need.geographies,
      requestedCapabilities: need.requested_capabilities,
      urgency: need.urgency,
      beneficiaryEstimate: need.beneficiary_estimate === null ? null : Number(need.beneficiary_estimate),
      budget: need.budget_currency ? {
        currency: need.budget_currency,
        minimum: Number(need.budget_min),
        maximum: Number(need.budget_max),
        basis: need.budget_basis
      } : null,
      evidence: need.evidence
    }, { now })
  }));
  return respond(res, 200, { ...page, data, requestId });
}
if (url.pathname === "/api/needs" && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  }
  const parsed = validateNeedSubmission(await readJson(req, 16_384));
  if (!parsed.ok) return respond(res, 422, { error: "validation_failed", details: parsed.errors, requestId });
  const data = await postgresStore.createUnfundedNeed(principal.subject, organizationId, parsed.value, idempotencyKey, requestId);
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}

  return false;
}
