const IATI_DATASTORE_ORIGIN = "https://api.iatistandard.org";
const IATI_ACTIVITY_PATH = "/datastore/activity/select";
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;

function retryDelay(response, attempt) {
  const retryAfter = response?.headers?.get?.("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(60_000, Math.max(0, date - Date.now()));
  }
  return Math.min(30_000, 1_000 * (2 ** attempt));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function buildIatiDatastoreUrl({ query, start = 0, rows = 250 } = {}) {
  if (typeof query !== "string" || !query.trim() || query.length > 2_000) {
    throw new TypeError("A bounded IATI Datastore query is required");
  }
  if (!Number.isSafeInteger(start) || start < 0 || start > 100_000_000) {
    throw new TypeError("IATI pagination start is invalid");
  }
  if (!Number.isSafeInteger(rows) || rows < 1 || rows > 1_000) {
    throw new TypeError("IATI page size must be between 1 and 1,000");
  }
  const url = new URL(IATI_ACTIVITY_PATH, IATI_DATASTORE_ORIGIN);
  url.searchParams.set("collection", "activity");
  url.searchParams.set("responsetype", "iati_json");
  url.searchParams.set("q", query.trim());
  url.searchParams.set("rows", String(rows));
  url.searchParams.set("start", String(start));
  return url;
}

export function extractIatiActivities(payload) {
  if (Array.isArray(payload)) return payload;
  const candidates = [
    payload?.["iati-activities"]?.["iati-activity"],
    payload?.["iati-activities"],
    payload?.["iati-activity"],
    payload?.iati_activities?.iati_activity,
    payload?.data?.["iati-activities"]?.["iati-activity"],
    payload?.data?.activities,
    payload?.activities
  ];
  for (const value of candidates) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") return [value];
  }
  if (payload?.["iati-identifier"] || payload?.iati_identifier) return [payload];
  if (Array.isArray(payload?.response?.docs)) {
    throw new TypeError("IATI Datastore returned flat Solr documents; request responsetype=iati_json");
  }
  throw new TypeError("IATI Datastore response did not contain structured activity records");
}

export async function fetchIatiDatastorePage({
  apiKey,
  query,
  start = 0,
  rows = 250,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
  maxRetries = 2
} = {}) {
  if (typeof apiKey !== "string" || apiKey.trim().length < 8 || apiKey.length > 512) {
    throw new TypeError("IATI Datastore API key is required");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("A Fetch implementation is required");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new TypeError("IATI request timeout is invalid");
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new TypeError("IATI retry count is invalid");
  }
  const url = buildIatiDatastoreUrl({ query, start, rows });
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response;
    const startedAt = Date.now();
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Ocp-Apim-Subscription-Key": apiKey.trim(),
          "User-Agent": "OpenGrantAtlas-IATI-Ingestion/1.0"
        },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error"
      });
      if (response.status === 429 || response.status >= 500) {
        if (attempt < maxRetries) {
          await sleep(retryDelay(response, attempt));
          continue;
        }
        const error = new Error("iati_datastore_upstream_retryable_status");
        error.code = response.status === 429 ? "IATI_RATE_LIMITED" : "IATI_UPSTREAM_UNAVAILABLE";
        error.statusCode = response.status;
        throw error;
      }
      if (!response.ok) {
        const error = new Error("iati_datastore_upstream_rejected_request");
        error.code = response.status === 401 || response.status === 403
          ? "IATI_API_KEY_REJECTED"
          : "IATI_UPSTREAM_REJECTED";
        error.statusCode = response.status;
        throw error;
      }
      const raw = await response.text();
      if (Buffer.byteLength(raw, "utf8") > MAX_RESPONSE_BYTES) {
        const error = new Error("iati_datastore_response_too_large");
        error.code = "IATI_RESPONSE_TOO_LARGE";
        throw error;
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        const error = new Error("iati_datastore_invalid_json");
        error.code = "IATI_INVALID_RESPONSE";
        throw error;
      }
      let activities;
      try {
        activities = extractIatiActivities(payload);
      } catch (parseError) {
        // A successful HTTP response with an invalid payload is a deterministic data error,
        // not a transient transport failure. Preserve its code and avoid pointless retries.
        parseError.code = parseError.code || "IATI_INVALID_RESPONSE_SHAPE";
        throw parseError;
      }
      const total = Number(
        payload?.total ?? payload?.["iati-activities"]?.["@total"]
        ?? payload?.response?.numFound ?? payload?.numFound
      );
      return {
        activities,
        total: Number.isSafeInteger(total) && total >= 0 ? total : null,
        start,
        rows,
        statusCode: response.status,
        durationMs: Date.now() - startedAt,
        responseHeaders: {
          etag: response.headers.get("etag"),
          lastModified: response.headers.get("last-modified")
        }
      };
    } catch (error) {
      lastError = error;
      if (error?.code && !["IATI_RATE_LIMITED", "IATI_UPSTREAM_UNAVAILABLE"].includes(error.code)) throw error;
      if (attempt >= maxRetries) break;
      await sleep(Math.min(30_000, 1_000 * (2 ** attempt)));
    }
  }
  const error = new Error("iati_datastore_request_failed");
  error.code = lastError?.code || "IATI_NETWORK_ERROR";
  error.statusCode = lastError?.statusCode;
  error.cause = lastError;
  throw error;
}
