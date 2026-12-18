import { queryInteger, send } from "../../http.js";

export async function handleSharedNetworkReads({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger: parseInteger = queryInteger }) {
  if (url.pathname === "/api/network/insights" && req.method === "GET") {
    const data = await postgresStore.listPublicNetworkInsights(principal.subject, organizationId);
    send(res, 200, { ...data, requestId });
    return true;
  }
  if (url.pathname === "/api/shared-needs" && req.method === "GET") {
    const page = await postgresStore.listSharedNeeds(principal.subject, organizationId, {
      limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { ...page, requestId });
    return true;
  }
  return false;
}
