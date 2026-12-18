import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function requiredText(value, label, min, max) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
    throw new TypeError(`${label} must contain between ${min} and ${max} characters`);
  }
  return value.trim();
}

export function createEvaluatorAppointmentSnapshot(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("An evaluator appointment is required");
  const workspaceId = String(input.workspaceId ?? "").toLowerCase();
  const evaluatorOrganizationId = String(input.evaluatorOrganizationId ?? "").toLowerCase();
  const partyOrganizationIds = input.partyOrganizationIds;
  if (!UUID.test(workspaceId) || !UUID.test(evaluatorOrganizationId)
    || !Array.isArray(partyOrganizationIds) || partyOrganizationIds.length !== 2
    || partyOrganizationIds.some(id => typeof id !== "string" || !UUID.test(id))) {
    throw new TypeError("A workspace, evaluator, and exactly two party organizations are required");
  }
  const parties = [...new Set(partyOrganizationIds.map(id => id.toLowerCase()))].sort();
  if (parties.length !== 2 || parties.includes(evaluatorOrganizationId)) {
    throw new TypeError("The evaluator must be independent of both execution parties");
  }
  const independenceDeclaration = requiredText(input.independenceDeclaration, "Independence declaration", 30, 2000);
  const conflictDisclosure = input.conflictDisclosure;
  if (!conflictDisclosure || typeof conflictDisclosure !== "object" || Array.isArray(conflictDisclosure)
    || Buffer.byteLength(canonicalJson(conflictDisclosure), "utf8") > 8000) {
    throw new TypeError("A bounded conflict disclosure object is required");
  }
  const snapshot = { workspaceId, evaluatorOrganizationId, partyOrganizationIds: parties, independenceDeclaration, conflictDisclosure };
  return Object.freeze({ ...snapshot, appointmentSnapshotSha256: createHash("sha256").update(canonicalJson(snapshot)).digest("hex") });
}

export function assessIndependentVerificationReadiness(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Verification context is required");
  const appointment = input.appointment;
  const evidence = input.evidence;
  const outcome = input.outcome;
  if (!appointment || !Array.isArray(appointment.partyOrganizationIds) || !UUID.test(appointment.evaluatorOrganizationId)
    || !HASH.test(appointment.appointmentSnapshotSha256) || !evidence || !outcome) {
    throw new TypeError("Appointment, evidence, and outcome context is incomplete");
  }
  const parties = new Set(appointment.partyOrganizationIds.map(id => String(id).toLowerCase()));
  const evaluator = appointment.evaluatorOrganizationId.toLowerCase();
  const latest = new Map();
  for (const event of input.authorizationEvents ?? []) {
    if (!event || !parties.has(String(event.authorizingOrganizationId).toLowerCase())
      || String(event.evaluatorOrganizationId).toLowerCase() !== evaluator
      || event.appointmentSnapshotSha256 !== appointment.appointmentSnapshotSha256
      || !["authorized", "revoked"].includes(event.action)
      || !Number.isFinite(Date.parse(event.createdAt))) continue;
    const key = String(event.authorizingOrganizationId).toLowerCase();
    const previous = latest.get(key);
    if (!previous || Date.parse(event.createdAt) > Date.parse(previous.createdAt)
      || (Date.parse(event.createdAt) === Date.parse(previous.createdAt) && String(event.id) > String(previous.id))) latest.set(key, event);
  }
  const missingAuthorizations = [...parties].filter(id => latest.get(id)?.action !== "authorized");
  const evidenceHashValid = HASH.test(evidence.contentSha256 ?? "")
    && evidence.contentSha256 === input.evidenceSha256
    && evidence.reviewStatus === "accepted"
    && outcome.evidenceId === evidence.id;
  const workspaceEligible = ["active", "completed"].includes(input.workspaceStatus);
  const evaluatorIsIndependent = !parties.has(evaluator);
  const ready = missingAuthorizations.length === 0 && evidenceHashValid && workspaceEligible && evaluatorIsIndependent;
  return Object.freeze({ ready, missingAuthorizations, evidenceHashValid, workspaceEligible, evaluatorIsIndependent });
}

export function createIndependentVerificationRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("A verification record is required");
  if (!["verified", "not_verified", "inconclusive"].includes(input.decision)) throw new TypeError("Invalid independent verification decision");
  for (const [key, label, min, max] of [
    ["methodology", "Methodology", 30, 4000],
    ["findings", "Findings", 30, 6000],
    ["limitations", "Limitations", 20, 3000]
  ]) requiredText(input[key], label, min, max);
  if (!HASH.test(input.evidenceSha256 ?? "") || !HASH.test(input.appointmentSnapshotSha256 ?? "")) {
    throw new TypeError("Evidence and appointment snapshot hashes are required");
  }
  if (input.verifiedMetricValue !== undefined && input.verifiedMetricValue !== null
    && (typeof input.verifiedMetricValue !== "number" || !Number.isFinite(input.verifiedMetricValue))) {
    throw new TypeError("Verified metric value must be a finite number");
  }
  return Object.freeze({
    decision: input.decision,
    evidenceSha256: input.evidenceSha256,
    appointmentSnapshotSha256: input.appointmentSnapshotSha256,
    methodology: input.methodology.trim(),
    findings: input.findings.trim(),
    limitations: input.limitations.trim(),
    verifiedMetricValue: input.verifiedMetricValue ?? null,
    verifiedUnit: input.verifiedUnit ?? null
  });
}
