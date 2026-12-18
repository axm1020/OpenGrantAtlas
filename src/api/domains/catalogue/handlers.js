import { queryInteger, send } from "../../http.js";

export async function handleCatalogueRead({ req, res, url, requestId, storageDriver, postgresStore, store, queryOpportunities }) {
  if (req.method === "GET" && url.pathname === "/api/opportunities") {
    if (storageDriver === "postgres") {
      const page = await postgresStore.listOpportunities({
        query: url.searchParams.get("q") || "",
        status: url.searchParams.get("status") || "",
        verification: url.searchParams.get("verification") || "",
        sourceHealth: url.searchParams.get("sourceHealth") || "",
        applicantType: url.searchParams.get("applicantType") || "",
        deadlineFrom: url.searchParams.get("deadlineFrom"),
        deadlineTo: url.searchParams.get("deadlineTo"),
        sort: url.searchParams.get("sort") || "deadline_asc",
        limit: queryInteger(url.searchParams.get("limit"), 25, 1, 100),
        offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
      });
      return send(res, 200, { ...page, requestId });
    }
    const items = await store.list();
    return send(res, 200, { ...queryOpportunities(items, url.searchParams), requestId });
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/opportunities/")) {
    const id = decodeURIComponent(url.pathname.slice("/api/opportunities/".length));
    const item = storageDriver === "postgres"
      ? await postgresStore.getOpportunity(id)
      : await store.get(id);
    return item
      ? send(res, 200, { data: item, requestId })
      : send(res, 404, { error: "not_found", requestId });
  }

  return false;
}
