import { createHash } from "node:crypto";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[a-f0-9]{64}$/;

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function normalizeUuidSet(values, label, min, max) {
  if (!Array.isArray(values) || values.length < min || values.length > max) {
    throw new TypeError(`${label} must contain between ${min} and ${max} UUIDs`);
  }
  const normalized = values.map(value => {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new TypeError(`${label} contains an invalid UUID`);
    return value.toLowerCase();
  });
  if (new Set(normalized).size !== normalized.length) throw new TypeError(`${label} must not contain duplicates`);
  return normalized.sort();
}

function deriveOriginatorIds(sourceNeedIds, needOrganizations, label) {
  if (!Array.isArray(needOrganizations)) throw new TypeError(`${label} must be derived from persisted source-need ownership`);
  const ownership = new Map();
  for (const item of needOrganizations) {
    if (!item || typeof item !== "object" || typeof item.needId !== "string"
      || !UUID_PATTERN.test(item.needId) || typeof item.organizationId !== "string"
      || !UUID_PATTERN.test(item.organizationId)) throw new TypeError(`${label} contains invalid source-need ownership`);
    const needId = item.needId.toLowerCase();
    if (ownership.has(needId)) throw new TypeError(`${label} contains duplicate source-need ownership`);
    ownership.set(needId, item.organizationId.toLowerCase());
  }
  const expected = new Set(sourceNeedIds);
  if (ownership.size !== expected.size || [...ownership.keys()].some(id => !expected.has(id))) {
    throw new TypeError(`${label} ownership must exactly cover the current and proposed source needs`);
  }
  return [...new Set(sourceNeedIds.map(id => ownership.get(id)))].sort();
}

export function createSourceSetAmendmentSnapshot(input, current) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || !current || typeof current !== "object" || Array.isArray(current)) {
    throw new TypeError("An amendment request and current candidate revision are required");
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
    || input.expectedVersion !== current.version) {
    const error = new Error("source_set_amendment_stale_base_version");
    error.code = "SOURCE_SET_AMENDMENT_STALE_VERSION";
    throw error;
  }
  if (typeof input.baseSnapshotSha256 !== "string" || !HASH_PATTERN.test(input.baseSnapshotSha256)
    || input.baseSnapshotSha256 !== current.snapshotSha256) {
    const error = new Error("source_set_amendment_base_snapshot_mismatch");
    error.code = "SOURCE_SET_AMENDMENT_BASE_SNAPSHOT_MISMATCH";
    throw error;
  }
  if (typeof input.reason !== "string" || input.reason.trim().length < 20 || input.reason.trim().length > 2000) {
    throw new TypeError("A reason between 20 and 2000 characters is required");
  }
  const currentNeedIds = normalizeUuidSet(current.sourceNeedIds, "Current source needs", 2, 30);
  const proposedNeedIds = normalizeUuidSet(input.sourceNeedIds, "Proposed source needs", 2, 30);
  const ownershipNeedIds = [...new Set([...currentNeedIds, ...proposedNeedIds])].sort();
  const ownership = input.sourceNeedOrganizations ?? current.sourceNeedOrganizations;
  const derivedByNeed = deriveOriginatorIds(ownershipNeedIds, ownership, "Source-need ownership");
  const ownershipByNeed = new Map(ownership.map(item => [item.needId.toLowerCase(), item.organizationId.toLowerCase()]));
  const currentOriginatorIds = [...new Set(currentNeedIds.map(id => ownershipByNeed.get(id)))].sort();
  const proposedOriginatorIds = [...new Set(proposedNeedIds.map(id => ownershipByNeed.get(id)))].sort();
  if (currentOriginatorIds.some(id => !id) || proposedOriginatorIds.some(id => !id)
    || derivedByNeed.length === 0) throw new TypeError("Every source need must have a persisted originator organization");
  const addedNeedIds = proposedNeedIds.filter(id => !currentNeedIds.includes(id));
  const removedNeedIds = currentNeedIds.filter(id => !proposedNeedIds.includes(id));
  const addedOriginatorIds = proposedOriginatorIds.filter(id => !currentOriginatorIds.includes(id));
  const removedOriginatorIds = currentOriginatorIds.filter(id => !proposedOriginatorIds.includes(id));
  if (addedNeedIds.length === 0 && removedNeedIds.length === 0) {
    throw new TypeError("A source-set amendment must change at least one source need");
  }
  const snapshot = {
    conceptId: current.conceptId,
    baseVersion: current.version,
    baseSnapshotSha256: current.snapshotSha256,
    sourceNeedIds: proposedNeedIds,
    sourceOrganizationIds: proposedOriginatorIds,
    reason: input.reason.trim()
  };
  if (typeof current.title !== "string" || !current.concept || typeof current.concept !== "object" || Array.isArray(current.concept)) {
    throw new TypeError("The current revision title and concept are required to bind the replacement revision");
  }
  const snapshotSha256 = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
  const revisionSnapshot = {
    title: current.title,
    concept: current.concept,
    sourceNeedIds: proposedNeedIds,
    sourceOrganizationIds: proposedOriginatorIds,
    version: current.version + 1
  };
  const revisionSnapshotSha256 = createHash("sha256").update(canonicalJson(revisionSnapshot)).digest("hex");
  return Object.freeze({
    ...snapshot,
    addedNeedIds,
    removedNeedIds,
    addedOriginatorIds,
    removedOriginatorIds,
    requiredApproverOrganizationIds: proposedOriginatorIds,
    revisionSnapshotSha256,
    snapshotSha256
  });
}

export function summarizeSourceSetAmendmentApprovals(amendment, events) {
  if (!amendment || typeof amendment !== "object" || !Array.isArray(events)) {
    throw new TypeError("An amendment and approval event list are required");
  }
  if (!HASH_PATTERN.test(amendment.snapshotSha256)
    || !Array.isArray(amendment.requiredApproverOrganizationIds)
    || amendment.requiredApproverOrganizationIds.length === 0) {
    throw new TypeError("The amendment approval snapshot is invalid");
  }
  const required = new Set(amendment.requiredApproverOrganizationIds.map(id => {
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw new TypeError("Invalid required approver organization");
    return id.toLowerCase();
  }));
  if (required.size !== amendment.requiredApproverOrganizationIds.length) throw new TypeError("Required approvers must be unique");
  const latest = new Map();
  for (const event of events) {
    if (!event || !required.has(String(event.organizationId).toLowerCase())) continue;
    if (event.snapshotSha256 !== amendment.snapshotSha256) continue;
    if (!["approved", "rejected", "revoked"].includes(event.action)) continue;
    if (!Number.isFinite(Date.parse(event.createdAt))) continue;
    const key = String(event.organizationId).toLowerCase();
    const previous = latest.get(key);
    if (!previous || Date.parse(event.createdAt) > Date.parse(previous.createdAt)
      || (Date.parse(event.createdAt) === Date.parse(previous.createdAt) && String(event.id) > String(previous.id))) {
      latest.set(key, event);
    }
  }
  const approvals = [...required].sort().map(organizationId => ({
    organizationId,
    action: latest.get(organizationId)?.action ?? "pending"
  }));
  const approvedCount = approvals.filter(item => item.action === "approved").length;
  const rejectedCount = approvals.filter(item => item.action === "rejected").length;
  return Object.freeze({
    totalApprovers: required.size,
    approvedApprovers: approvedCount,
    pendingApprovers: approvals.filter(item => item.action === "pending" || item.action === "revoked").length,
    rejectedApprovers: rejectedCount,
    unanimous: approvedCount === required.size,
    blocked: rejectedCount > 0,
    approvals
  });
}
