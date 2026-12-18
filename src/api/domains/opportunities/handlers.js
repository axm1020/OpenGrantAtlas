import { send } from "../../http.js";

export async function handleOpportunitySignals({ req, res, url, requestId, postgresStore, listOpportunitySignals }) {
  const match = url.pathname.match(/^\\/api\\/opportunities\\/([^/]+)\\/signals$/);
  if (req.method !== "GET" || !match) return false;
  if (!postgresStore) {
    send(res, 503, { error: "signal_storage_not_configured", requestId });
    return true;
  }
  const signals = await listOpportunitySignals(postgresStore.pool, decodeURIComponent(match[1]));
  send(res, 200, { ...signals, requestId });
  return true;
}
