import { send } from "../../http.js";

export async function handleAuditRoutes({
  req, res, url, requestId, postgresStore, principal, organizationId, queryInteger
}) {
  if (url.pathname === "/api/audit/verify" && req.method === "GET") {
    const result = await postgresStore.verifyAuditChain(principal.subject, organizationId, {
      maxEvents: queryInteger(url.searchParams.get("maxEvents"), 10_000, 1, 10_000)
    });
    send(res, 200, { data: result, requestId });
    return true;
  }
  if (url.pathname === "/api/audit" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 50);
    const offset = Number(url.searchParams.get("offset") || 0);
    const data = await postgresStore.listAuditEvents(principal.subject, organizationId, { limit, offset });
    send(res, 200, { data, count: data.length, requestId });
    return true;
  }
  return false;
}
