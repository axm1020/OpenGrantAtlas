import { queryInteger, send } from "../../http.js";

export async function handleFunderEngagements({
  req, res, url, requestId, postgresStore, principal, organizationId, queryInteger: parseInteger = queryInteger, readJson
}) {
  const respond = (...args) => { send(...args); return true; };
if (url.pathname === "/api/funder-engagements" && req.method === "GET") {
  const page = await postgresStore.listFunderEngagements(principal.subject, organizationId, {
    limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
    offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
  });
  return respond(res, 200, { ...page, requestId });
}
if (url.pathname === "/api/funder-engagements" && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 4_096);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!body || typeof body !== "object" || Array.isArray(body)
    || !uuid.test(body.candidateOwnerOrganizationId || "") || !uuid.test(body.candidateId || "")
    || !Number.isSafeInteger(body.candidateVersion) || body.candidateVersion < 1
    || typeof body.candidateSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.candidateSnapshotSha256)) {
    return respond(res, 422, { error: "invalid_funder_engagement", requestId });
  }
  const data = await postgresStore.createFunderEngagement(principal.subject, organizationId, body, idempotencyKey, requestId);
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const funderEngagementTransition = url.pathname.match(/^\/api\/funder-engagements\/([0-9a-f-]{36})\/(withdraw-interest|request-due-diligence|submit-due-diligence|issue-indicative-terms|close)$/i);
if (funderEngagementTransition && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 16_384);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.length > 2_000))
    || (body.details !== undefined && (!body.details || typeof body.details !== "object" || Array.isArray(body.details)))) {
    return respond(res, 422, { error: "invalid_funder_engagement_transition", requestId });
  }
  const action = ({
    "withdraw-interest": "interest_withdrawn",
    "request-due-diligence": "due_diligence_requested",
    "submit-due-diligence": "due_diligence_submitted",
    "issue-indicative-terms": "indicative_terms_issued",
    close: "closed"
  })[funderEngagementTransition[2]];
  const data = await postgresStore.transitionFunderEngagement(principal.subject, organizationId,
    funderEngagementTransition[1], action, body, idempotencyKey, requestId);
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}

  return false;
}
