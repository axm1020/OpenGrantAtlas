import { createHash } from "node:crypto";
import { queryInteger, send } from "../../http.js";

export async function handleProjectRoutes({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson, validateProject, listCatalogue, scoreOpportunity
}) {
  const respond = (...args) => { send(...args); return true; };
if (url.pathname === "/api/projects" && req.method === "GET") {
  const page = await postgresStore.listProjects(principal.subject, organizationId, {
    limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
    offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
  });
  return respond(res, 200, { ...page, requestId });
}
if (url.pathname === "/api/projects" && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const parsed = validateProject(await readJson(req));
  if (!parsed.ok || !parsed.value.name) return respond(res, 422, { error: "validation_failed", details: parsed.errors || ["project_name_required"], requestId });
  const data = await postgresStore.createProject(principal.subject, organizationId, parsed.value, requestId);
  return respond(res, 201, { data, requestId });
}

const parts = url.pathname.split("/").filter(Boolean);
if (parts[0] === "api" && parts[1] === "projects" && parts.length === 3 && req.method === "GET") {
  const id = decodeURIComponent(parts[2]);
  const data = await postgresStore.getProject(principal.subject, organizationId, id);
  return data ? send(res, 200, { data, requestId }) : send(res, 404, { error: "not_found", requestId });
}
if (parts[0] === "api" && parts[1] === "projects" && parts.length === 4 && parts[3] === "evidence" && req.method === "POST") {
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
  const id = decodeURIComponent(parts[2]);
  const body = await readJson(req);
  const parsed = validateProject({ evidence: [body] });
  if (!parsed.ok || parsed.value.evidence.length !== 1) return respond(res, 422, { error: "evidence_must_include_type_and_https_reference", requestId });
  const project = await postgresStore.getProject(principal.subject, organizationId, id);
  if (!project) return respond(res, 404, { error: "not_found", requestId });
  const data = await postgresStore.addProjectEvidence(principal.subject, organizationId, id, parsed.value.evidence[0], requestId);
  return data ? send(res, 201, { data, requestId }) : send(res, 409, { error: "evidence_already_exists", requestId });
}
if (parts[0] === "api" && parts[1] === "projects" && parts.length === 4 && parts[3] === "matches" && req.method === "POST") {
  const id = decodeURIComponent(parts[2]);
  const project = await postgresStore.getProject(principal.subject, organizationId, id);
  if (!project) return respond(res, 404, { error: "not_found", requestId });
  const evidence = await postgresStore.listProjectEvidence(principal.subject, organizationId, id);
  const projectInput = {
    name: project.name,
    description: project.description,
    themes: project.themes,
    applicantType: project.applicant_type,
    countryCode: project.country_code,
    openSource: project.open_source,
    licenseSpdx: project.license_spdx,
    evidence: evidence.map(item => ({ type: item.evidence_type, title: item.title, reference: item.reference_url }))
  };
  const opportunities = await listCatalogue();
  const matches = opportunities.map(opportunity => ({
    opportunity,
    match: scoreOpportunity(projectInput, opportunity)
  })).sort((a, b) => b.match.score - a.match.score);
  const inputFingerprint = createHash("sha256").update(JSON.stringify(projectInput)).digest("hex");
  const catalogueSnapshot = opportunities.map(item => ({
    id: item.id,
    sourceUrl: item.sourceUrl,
    name: item.name,
    funder: item.funder,
    themes: item.themes,
    applicantTypes: item.applicantTypes,
    requirements: item.requirements,
    deadline: item.deadline,
    verificationStatus: item.verificationStatus,
    sourceHealthStatus: item.sourceHealthStatus,
    lastVerifiedAt: item.lastVerifiedAt,
    status: item.status,
    lastChecked: item.lastChecked,
    updatedAt: item.updatedAt
  })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const catalogueFingerprint = createHash("sha256").update(JSON.stringify(catalogueSnapshot)).digest("hex");
  const run = await postgresStore.recordMatchRun(principal.subject, organizationId, id, {
    algorithmVersion: "matching-v2",
    inputFingerprint,
    catalogueFingerprint,
    results: matches
  }, requestId);
  return respond(res, 201, { data: run, matches, requestId });
}

  return false;
}
