import { send } from "../../http.js";

export async function handleComplianceAssessment({ req, res, url, requestId, readJson, assessGrantCompliance }) {
  if (req.method !== "POST" || url.pathname !== "/api/compliance/assess") return false;
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
    send(res, 415, { error: "application_json_required", requestId });
    return true;
  }
  const assessment = assessGrantCompliance(await readJson(req, 16_384));
  if (!assessment.ok) {
    send(res, 422, { error: "validation_failed", details: assessment.errors, requestId });
    return true;
  }
  send(res, 200, { data: assessment, requestId });
  return true;
}
