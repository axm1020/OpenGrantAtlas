import { queryInteger, send } from "../../http.js";

export async function handleComplianceWorkflow({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson, assessGrantCompliance
}) {
  const respond = (...args) => { send(...args); return true; };
if (url.pathname === "/api/compliance/summary" && req.method === "GET") {
  const data = await postgresStore.getComplianceOperationsSummary(principal.subject, organizationId);
  return respond(res, 200, { data, requestId });
}
if (url.pathname === "/api/compliance/assessments" && req.method === "GET") {
  const page = await postgresStore.listComplianceAssessments(principal.subject, organizationId, {
    limit: parseInteger(url.searchParams.get("limit"), 25, 1, 100),
    offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
  });
  return respond(res, 200, { ...page, requestId });
}
if (url.pathname === "/api/compliance/assessments" && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  }
  const body = await readJson(req, 16_384);
  const assessment = assessGrantCompliance(body);
  if (!assessment.ok) return respond(res, 422, { error: "validation_failed", details: assessment.errors, requestId });
  const data = await postgresStore.createComplianceAssessment(principal.subject, organizationId, {
    idempotencyKey,
    projectId: body.projectId || null,
    jurisdiction: body.jurisdiction,
    actor: body.actor,
    assessment
  }, requestId);
  return respond(res, 201, { data, requestId });
}
const evidenceTaskMatch = url.pathname.match(/^\/api\/compliance\/assessments\/([0-9a-f-]{36})\/tasks\/([0-9a-f-]{36})\/evidence$/i);
if (evidenceTaskMatch && req.method === "GET") {
  const data = await postgresStore.listComplianceTaskEvidence(principal.subject, organizationId, evidenceTaskMatch[1], evidenceTaskMatch[2]);
  return respond(res, 200, { data, requestId });
}
if (evidenceTaskMatch && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const body = await readJson(req, 4_096);
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evidenceId)) {
    return respond(res, 422, { error: "valid_evidence_id_required", requestId });
  }
  const data = await postgresStore.linkComplianceTaskEvidence(principal.subject, organizationId, evidenceTaskMatch[1], evidenceTaskMatch[2], body.evidenceId, requestId);
  return respond(res, 201, { data, requestId });
}
const evidenceReviewMatch = url.pathname.match(/^\/api\/compliance\/evidence\/([0-9a-f-]{36})\/review$/i);
if (evidenceReviewMatch && req.method === "PATCH") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const body = await readJson(req, 4_096);
  if (!body || typeof body !== "object" || Array.isArray(body) || !["accepted","rejected"].includes(body.reviewStatus) || (body.reviewNote !== undefined && body.reviewNote !== null && (typeof body.reviewNote !== "string" || body.reviewNote.length > 2000))) {
    return respond(res, 422, { error: "invalid_evidence_review", requestId });
  }
  const data = await postgresStore.reviewComplianceTaskEvidence(principal.subject, organizationId, evidenceReviewMatch[1], body, requestId);
  return respond(res, 200, { data, requestId });
}
const complianceParts = url.pathname.split("/").filter(Boolean);
if (complianceParts.length === 4 && complianceParts[0] === "api" && complianceParts[1] === "compliance" && complianceParts[2] === "assessments" && req.method === "GET") {
  const data = await postgresStore.getComplianceAssessment(principal.subject, organizationId, decodeURIComponent(complianceParts[3]));
  return data ? send(res, 200, { data, requestId }) : send(res, 404, { error: "not_found", requestId });
}
if (complianceParts.length === 7 && complianceParts[0] === "api" && complianceParts[1] === "compliance" && complianceParts[2] === "assessments" && complianceParts[4] === "tasks" && complianceParts[6] === "status" && req.method === "PATCH") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const body = await readJson(req, 8_192);
  const statuses = ["complete","in_progress","missing","not_applicable"];
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return respond(res, 422, { error: "validation_failed", details: ["request_body_must_be_object"], requestId });
  if (!statuses.includes(body.status)) errors.push("valid_task_status_required");
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) errors.push("expected_version_required");
  if (body.owner !== undefined && body.owner !== null && (typeof body.owner !== "string" || body.owner.trim().length > 120)) errors.push("invalid_owner");
  if (body.dueDate !== undefined && body.dueDate !== null && (typeof body.dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate) || !Number.isFinite(Date.parse(body.dueDate + "T00:00:00Z")) || new Date(body.dueDate + "T00:00:00Z").toISOString().slice(0,10) !== body.dueDate)) errors.push("invalid_due_date");
  for (const key of ["estimatedHours","estimatedEffortCost"]) if (body[key] !== undefined && body[key] !== null && (typeof body[key] !== "number" || !Number.isFinite(body[key]) || body[key] < 0 || body[key] > 1000000000)) errors.push("invalid_" + key);
  if (body.currency !== undefined && body.currency !== null && (typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency))) errors.push("invalid_currency");
  if (body.estimatedEffortCost !== undefined && body.estimatedEffortCost !== null && (typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency))) errors.push("currency_required_for_effort_cost");
  if (body.status === "not_applicable" && body.reviewerApprovedNotApplicable !== true) errors.push("reviewer_approval_required");
  if (errors.length) return respond(res, 422, { error: "validation_failed", details: errors, requestId });
  const data = await postgresStore.updateComplianceTask(
    principal.subject, organizationId, decodeURIComponent(complianceParts[3]),
    decodeURIComponent(complianceParts[5]),
    { ...body, owner: body.owner?.trim() || null }, requestId
  );
  return respond(res, 200, { data, requestId });
}

if (url.pathname === "/api/audit/verify" && req.method === "GET") {
  const result = await postgresStore.verifyAuditChain(principal.subject, organizationId, {
    maxEvents: parseInteger(url.searchParams.get("maxEvents"), 10_000, 1, 10_000)
  });
  return respond(res, 200, { data: result, requestId });
}
if (url.pathname === "/api/audit" && req.method === "GET") {
  const limit = Number(url.searchParams.get("limit") || 50);
  const offset = Number(url.searchParams.get("offset") || 0);
  const data = await postgresStore.listAuditEvents(principal.subject, organizationId, { limit, offset });
  return respond(res, 200, { data, count: data.length, requestId });
}

  return false;
}
