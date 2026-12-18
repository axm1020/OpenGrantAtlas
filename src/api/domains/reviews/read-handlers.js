import { send } from "../../http.js";

export async function handleSourceReviewReads({
  req, res, url, requestId, sourceReviewPool, queryInteger,
  getSourceReviewSummary, getSourceReviewSnapshot, listSourceReviewHistory,
  listSourceReviewQueue, countSourceReviewQueue,
  listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory
}) {
  if (req.method === "GET" && url.pathname === "/api/source-reviews/summary") {
    const summary = await getSourceReviewSummary(sourceReviewPool);
    send(res, 200, { data: summary, requestId });
    return true;
  }
  const snapshotParts = url.pathname.split("/").filter(Boolean);
  if (req.method === "GET" && snapshotParts.length === 5 &&
      snapshotParts[0] === "api" && snapshotParts[1] === "source-reviews" && snapshotParts[3] === "snapshots") {
    const opportunityId = decodeURIComponent(snapshotParts[2]);
    const snapshotId = decodeURIComponent(snapshotParts[4]);
    const snapshot = await getSourceReviewSnapshot(sourceReviewPool, opportunityId, snapshotId);
    send(res, 200, { data: snapshot, requestId });
    return true;
  }
  const historyParts = url.pathname.split("/").filter(Boolean);
  if (req.method === "GET" && historyParts.length === 4 &&
      historyParts[0] === "api" && historyParts[1] === "source-reviews" && historyParts[3] === "history") {
    const opportunityId = decodeURIComponent(historyParts[2]);
    const history = await listSourceReviewHistory(sourceReviewPool, opportunityId, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { ...history, requestId });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/source-reviews") {
    const limit = queryInteger(url.searchParams.get("limit"), 50, 1, 100);
    const offset = queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
    const filters = {
      reason: url.searchParams.get("reason") || undefined,
      sourceHealth: url.searchParams.get("sourceHealth") || undefined,
      verification: url.searchParams.get("verification") || undefined,
      q: url.searchParams.get("q") || undefined
    };
    try {
      const [data, count] = await Promise.all([
        listSourceReviewQueue(sourceReviewPool, { limit, offset, ...filters }),
        countSourceReviewQueue(sourceReviewPool, filters)
      ]);
      send(res, 200, { data, count, limit, offset, hasMore: offset + data.length < count, filters, requestId });
    } catch (error) {
      if (error instanceof TypeError) {
        send(res, 400, { error: "invalid_source_review_filter", requestId });
        return true;
      }
      throw error;
    }
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/signal-review-queue") {
    const field = url.searchParams.get("field");
    try {
      const page = await listOpportunitySignalReviewQueue(sourceReviewPool, {
        limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
        offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
        field: field || null
      });
      send(res, 200, { ...page, requestId });
    } catch (error) {
      if (error instanceof TypeError) {
        send(res, 400, { error: "invalid_signal_review_filter", requestId });
        return true;
      }
      throw error;
    }
    return true;
  }
  const signalHistoryMatch = url.pathname.match(/^\\/api\\/signal-candidates\\/([0-9a-f-]{36})\\/history$/i);
  if (req.method === "GET" && signalHistoryMatch) {
    try {
      const history = await listOpportunitySignalReviewHistory(sourceReviewPool, signalHistoryMatch[1], {
        limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
        offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
      });
      send(res, 200, { ...history, requestId });
    } catch (error) {
      if (error instanceof TypeError) {
        send(res, 400, { error: "invalid_signal_candidate_id", requestId });
        return true;
      }
      throw error;
    }
    return true;
  }
  return false;
}
