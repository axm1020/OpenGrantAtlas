import { send } from "../../http.js";

export async function handleMatchingRequest({ req, res, url, requestId, readJson, validateProject, listCatalogue, scoreOpportunity }) {
  if (req.method !== "POST" || url.pathname !== "/api/match") return false;
  if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
    send(res, 415, { error: "application_json_required", requestId });
    return true;
  }
  const parsed = validateProject(await readJson(req));
  if (!parsed.ok) {
    send(res, 422, { error: "validation_failed", details: parsed.errors, requestId });
    return true;
  }
  const items = await listCatalogue();
  const rows = items.map(opportunity => ({ opportunity, match: scoreOpportunity(parsed.value, opportunity) }))
    .sort((a, b) => b.match.score - a.match.score);
  send(res, 200, { data: rows, count: rows.length, requestId });
  return true;
}
