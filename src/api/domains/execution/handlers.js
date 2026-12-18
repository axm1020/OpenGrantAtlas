import { send } from "../../http.js";

export async function handleCoalitionExecution({
  req, res, url, requestId, postgresStore, principal, organizationId, readJson
}) {
  const respond = (...args) => { send(...args); return true; };
if (url.pathname === "/api/coalition-execution-workspaces" && req.method === "GET") {
  const page = await postgresStore.listCoalitionExecutionWorkspaces(principal.subject, organizationId);
  return respond(res, 200, { ...page, requestId });
}
const milestoneList = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/milestones$/i);
if (milestoneList && req.method === "GET") {
  const page = await postgresStore.listCoalitionExecutionMilestones(principal.subject, organizationId, milestoneList[1]);
  return respond(res, 200, { ...page, requestId });
}
const evaluatorAuthorizations = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evaluator-authorizations$/i);
if (evaluatorAuthorizations && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 12_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.evaluatorOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evaluatorOrganizationId)
    || !["authorized", "revoked"].includes(body.action)
    || typeof body.independenceDeclaration !== "string" || body.independenceDeclaration.trim().length < 30 || body.independenceDeclaration.length > 2000
    || !body.conflictDisclosure || typeof body.conflictDisclosure !== "object" || Array.isArray(body.conflictDisclosure)
    || Buffer.byteLength(JSON.stringify(body.conflictDisclosure), "utf8") > 8000) {
    return respond(res, 422, { error: "invalid_evaluator_authorization", requestId });
  }
  const data = await postgresStore.recordCoalitionExecutionEvaluatorAuthorization(
    principal.subject, organizationId, evaluatorAuthorizations[1], body, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const independentVerifications = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/independent-verifications$/i);
if (independentVerifications && req.method === "GET") {
  const page = await postgresStore.listCoalitionExecutionIndependentVerifications(
    principal.subject, organizationId, independentVerifications[1]
  );
  return respond(res, 200, { ...page, requestId });
}
if (independentVerifications && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 16_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.outcomeId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.outcomeId)
    || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evidenceId)
    || !["verified", "not_verified", "inconclusive"].includes(body.decision)
    || typeof body.evidenceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.evidenceSha256)
    || typeof body.appointmentSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.appointmentSnapshotSha256)) {
    return respond(res, 422, { error: "invalid_independent_verification", requestId });
  }
  const data = await postgresStore.recordCoalitionExecutionIndependentVerification(
    principal.subject, organizationId, { ...body, workspaceId: independentVerifications[1] }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const evidenceList = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evidence$/i);
if (evidenceList && req.method === "GET") {
  const page = await postgresStore.listCoalitionExecutionEvidence(principal.subject, organizationId, evidenceList[1]);
  return respond(res, 200, { ...page, requestId });
}
const coalitionMilestones = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/milestones$/i);
if (coalitionMilestones && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 24_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.title !== "string" || body.title.trim().length < 5 || body.title.length > 240
    || typeof body.description !== "string" || body.description.trim().length < 20 || body.description.length > 3_000
    || typeof body.responsibleOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.responsibleOrganizationId)
    || !Array.isArray(body.acceptanceCriteria) || body.acceptanceCriteria.length < 1 || body.acceptanceCriteria.length > 30
    || (body.targetDate !== undefined && body.targetDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(body.targetDate))) {
    return respond(res, 422, { error: "invalid_coalition_execution_milestone", requestId });
  }
  const data = await postgresStore.createCoalitionExecutionMilestone(
    principal.subject, organizationId, coalitionMilestones[1], {
      title: body.title.trim(), description: body.description.trim(),
      responsibleOrganizationId: body.responsibleOrganizationId, targetDate: body.targetDate ?? null,
      acceptanceCriteria: body.acceptanceCriteria
    }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const milestoneTransition = url.pathname.match(/^\/api\/coalition-execution-milestones\/([0-9a-f-]{36})\/(start|block|submit|accept|reject|reopen|cancel)$/i);
if (milestoneTransition && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 8_192);
  const action = ({ start: "started", block: "blocked", submit: "submitted", accept: "accepted", reject: "rejected", reopen: "reopened", cancel: "cancelled" })[milestoneTransition[2]];
  if (!body || typeof body !== "object" || Array.isArray(body)
    || (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.length > 2_000))) {
    return respond(res, 422, { error: "invalid_coalition_milestone_transition", requestId });
  }
  const data = await postgresStore.transitionCoalitionExecutionMilestone(
    principal.subject, organizationId, milestoneTransition[1], action, { note: body.note }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const coalitionEvidence = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/evidence$/i);
if (coalitionEvidence && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 32_000);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.title !== "string" || typeof body.description !== "string"
    || typeof body.sourceUrl !== "string" || typeof body.contentSha256 !== "string"
    || typeof body.evidenceType !== "string") return respond(res, 422, { error: "invalid_coalition_execution_evidence", requestId });
  const data = await postgresStore.submitCoalitionExecutionEvidence(
    principal.subject, organizationId, coalitionEvidence[1], {
      milestoneId: body.milestoneId ?? null, evidenceType: body.evidenceType,
      title: body.title, description: body.description, sourceUrl: body.sourceUrl,
      contentSha256: body.contentSha256, metricSnapshot: body.metricSnapshot ?? {}
    }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const coalitionOutcomes = url.pathname.match(/^\/api\/coalition-execution-workspaces\/([0-9a-f-]{36})\/outcomes$/i);
if (coalitionOutcomes && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 16_384);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.evidenceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.evidenceId)
    || typeof body.metricCode !== "string" || typeof body.metricName !== "string"
    || typeof body.value !== "number" || !Number.isFinite(body.value)
    || typeof body.unit !== "string" || typeof body.measurementMethod !== "string"
    || typeof body.measurementPeriodStart !== "string" || typeof body.measurementPeriodEnd !== "string") {
    return respond(res, 422, { error: "invalid_coalition_execution_outcome", requestId });
  }
  const data = await postgresStore.reportCoalitionExecutionOutcome(
    principal.subject, organizationId, coalitionOutcomes[1], body.evidenceId, {
      metricCode: body.metricCode, metricName: body.metricName, value: body.value,
      unit: body.unit, baselineValue: body.baselineValue ?? null,
      targetValue: body.targetValue ?? null, measurementMethod: body.measurementMethod,
      measurementPeriodStart: body.measurementPeriodStart,
      measurementPeriodEnd: body.measurementPeriodEnd
    }, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}
const evidenceReview = url.pathname.match(/^\/api\/coalition-execution-evidence\/([0-9a-f-]{36})\/review$/i);
if (evidenceReview && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
  const body = await readJson(req, 4_096);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || !["accepted", "rejected"].includes(body.decision)
    || typeof body.reason !== "string" || body.reason.trim().length < 10 || body.reason.length > 2_000) {
    return respond(res, 422, { error: "invalid_coalition_evidence_review", requestId });
  }
  const data = await postgresStore.reviewCoalitionExecutionEvidence(
    principal.subject, organizationId, evidenceReview[1], body.decision, body.reason, idempotencyKey, requestId
  );
  return respond(res, data.replayed ? 200 : 201, { data, requestId });
}

  return false;
}
