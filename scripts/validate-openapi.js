import SwaggerParser from "@apidevtools/swagger-parser";
import { resolve } from "node:path";

const specificationPath = resolve(process.cwd(), "openapi.yaml");
const api = await SwaggerParser.validate(specificationPath);

if (api.openapi !== "3.1.0") {
  throw new Error(`Expected OpenAPI 3.1.0, received ${api.openapi ?? "unknown"}`);
}

const methods = ["get", "post", "put", "patch", "delete", "options", "head", "trace"];
const operationEntries = Object.entries(api.paths ?? {}).flatMap(([path, pathItem]) =>
  methods.flatMap(method => pathItem[method] ? [{ path, method, operation: pathItem[method] }] : [])
);
const operations = operationEntries.length;
const operationIds = operationEntries.map(({ operation }) => operation.operationId).filter(Boolean);
const duplicateOperationIds = operationIds.filter((id, index) => operationIds.indexOf(id) !== index);

if (duplicateOperationIds.length) {
  throw new Error(`OpenAPI operationId values must be unique: ${[...new Set(duplicateOperationIds)].join(", ")}`);
}

const requiredOperationIds = [
  "getHealth",
  "getReadiness",
  "listOpportunities",
  "createOpportunityDisabled",
  "getOpportunity",
  "matchProject",
  "listProjects",
  "createProject",
  "getProject",
  "addProjectEvidence",
  "createProjectMatchRun",
  "listAuditEvents",
  "verifyAuditChain",
  "listSourceReviews",
  "getSourceReviewSummary",
  "getSourceReviewHistory",
  "getSourceReviewSnapshot",
  "decideSourceReview"
];
const missingOperationIds = requiredOperationIds.filter(id => !operationIds.includes(id));

if (missingOperationIds.length) {
  throw new Error(`OpenAPI contract is missing required operations: ${missingOperationIds.join(", ")}`);
}

const protectedTags = new Set(["Tenant", "Audit", "Curator"]);
const unprotectedOperations = operationEntries
  .filter(({ operation }) => (operation.tags ?? []).some(tag => protectedTags.has(tag)))
  .filter(({ operation }) => !Array.isArray(operation.security) || operation.security.length === 0)
  .map(({ method, path }) => `${method.toUpperCase()} ${path}`);

if (unprotectedOperations.length) {
  throw new Error(`Protected operations must declare security requirements: ${unprotectedOperations.join(", ")}`);
}

const curatorDecision = operationEntries.find(({ operation }) => operation.operationId === "decideSourceReview");
if (!curatorDecision) throw new Error("Curator decision operation is required");

const idempotencyParameter = (curatorDecision.operation.parameters ?? [])
  .find(parameter => parameter.in === "header" && parameter.name.toLowerCase() === "idempotency-key");
const decisionSchema = curatorDecision.operation.requestBody?.content?.["application/json"]?.schema;
const decisionProperties = decisionSchema?.properties ?? {};

if (!idempotencyParameter?.required || decisionSchema?.required?.includes("expectedSnapshotId") !== true) {
  throw new Error("Curator decisions must require Idempotency-Key and expectedSnapshotId");
}
if (!curatorDecision.operation.security?.length) {
  throw new Error("Curator decisions must require bearer authentication");
}

process.stdout.write(
  `OpenAPI ${api.openapi} valid: ${operations} operations across ${Object.keys(api.paths).length} paths; ${requiredOperationIds.length} required operations, unique IDs, and protected-route security verified.\n`
);
