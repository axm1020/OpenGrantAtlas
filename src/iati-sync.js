import { Pool } from "pg";
import { fileURLToPath } from "node:url";
import { normalizeIatiActivity } from "./iati-interoperability.js";

const ENDPOINT = "https://api.iatistandard.org/datastore/activity/select";
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const MAX_PAGES = 20;
const REQUEST_TIMEOUT_MS = 20_000;

function unwrapActivity(record) {
  let value = record?.iati_json ?? record?.iatiJson ?? record;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { throw new Error("iati_record_json_invalid"); }
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) throw new Error("iati_record_activity_ambiguous");
    value = value[0];
  }
  if (value?.["iati-activity"]) {
    const activities = Array.isArray(value["iati-activity"]) ? value["iati-activity"] : [value["iati-activity"]];
    if (activities.length !== 1) throw new Error("iati_record_activity_ambiguous");
    value = activities[0];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("iati_record_shape_invalid");
  return value;
}

export async function fetchIatiPage({ apiKey, start = 0, rows = DEFAULT_PAGE_SIZE, fetchImpl = fetch }) {
  if (typeof apiKey !== "string" || apiKey.trim().length < 8 || apiKey.length > 512 || /[\r\n]/.test(apiKey)) {
    throw new TypeError("IATI_API_SUBSCRIPTION_KEY is required");
  }
  if (!Number.isSafeInteger(start) || start < 0 || start > 1_000_000
    || !Number.isSafeInteger(rows) || rows < 1 || rows > MAX_PAGE_SIZE) {
    throw new RangeError("IATI pagination bounds are invalid");
  }
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({ q: "*:*", wt: "json", fl: "iati_json", rows: String(rows), start: String(start) });
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { accept: "application/json", "Ocp-Apim-Subscription-Key": apiKey, "user-agent": "OpenGrantAtlas-IATI-Ingestion/1.0" }
  });
  if (!response.ok) throw new Error(`iati_datastore_http_${response.status}`);
  const payload = await response.json();
  const docs = payload?.response?.docs;
  if (!Array.isArray(docs)) throw new Error("iati_datastore_response_invalid");
  const total = Number(payload.response.numFound);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("iati_datastore_total_invalid");
  return { docs, total };
}

export async function ingestIatiActivities(pool, {
  apiKey, pageSize = DEFAULT_PAGE_SIZE, maxPages = 1, fetchPage = fetchIatiPage
}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES
    || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new RangeError("IATI ingestion limits are invalid");
  }
  let fetched = 0, inserted = 0, unchanged = 0, rejected = 0;
  const errors = [];
  let total = null;
  for (let page = 0; page < maxPages; page += 1) {
    const start = page * pageSize;
    const result = await fetchPage({ apiKey, start, rows: pageSize });
    total = result.total;
    if (result.docs.length === 0) break;
    for (const record of result.docs) {
      fetched += 1;
      try {
        const normalized = normalizeIatiActivity(unwrapActivity(record));
        const activity = normalized.activity;
        const client = await pool.connect();
        try {
          const saved = await client.query(
            `INSERT INTO iati_activity_snapshots
              (activity_identifier, content_hash, standard_version, reporting_organization,
               activity, provenance, source_endpoint)
             VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7)
             ON CONFLICT (activity_identifier, content_hash) DO NOTHING
             RETURNING id`,
            [activity.identifier, normalized.provenance.contentHash, activity.standardVersion,
              JSON.stringify(activity.reportingOrganization), JSON.stringify(activity),
              JSON.stringify({ ...normalized.provenance, capturedAt: new Date().toISOString(), limitations: normalized.limitations }),
              ENDPOINT]
          );
          if (saved.rowCount) inserted += 1;
          else unchanged += 1;
        } finally { client.release(); }
      } catch (error) {
        rejected += 1;
        if (errors.length < 20) errors.push({ index: fetched - 1, code: String(error?.message || "iati_record_rejected").slice(0, 160) });
      }
    }
    if (start + result.docs.length >= result.total || result.docs.length < pageSize) break;
  }
  return { fetched, inserted, unchanged, rejected, totalAvailable: total, pagesRequested: Math.ceil(fetched / pageSize), errors };
}

async function main() {
  const apiKey = process.env.IATI_API_SUBSCRIPTION_KEY;
  const connectionString = process.env.DATABASE_IATI_URL;
  if (!apiKey || !connectionString) throw new Error("IATI_API_SUBSCRIPTION_KEY and DATABASE_IATI_URL are required");
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000, application_name: "opengrant-atlas-iati-ingestion" });
  try {
    const result = await ingestIatiActivities(pool, {
      apiKey,
      pageSize: Number(process.env.IATI_PAGE_SIZE || DEFAULT_PAGE_SIZE),
      maxPages: Number(process.env.IATI_MAX_PAGES || 5)
    });
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.rejected > 0) process.exitCode = 2;
  } finally { await pool.end(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    process.stderr.write(`iati_ingestion_failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
