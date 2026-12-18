import { createHash, createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { normalizeIatiActivity } from "./iati-interoperability.js";
import { fetchIatiDatastorePage } from "./iati-datastore-client.js";

const DEFAULT_INTERVAL_MS = 15_000;
const WORKER_LEASE_SECONDS = 180;
const REQUEST_TIMEOUT_MS = 20_000;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fingerprintSecret(value) {
  // Use HMAC with a deployment-provided pepper so a leaked database fingerprint
  // cannot be used as an offline oracle for a low-entropy or reused API key.
  const pepper = requiredEnvironment("IATI_FINGERPRINT_PEPPER");
  if (Buffer.byteLength(pepper, "utf8") < 32) {
    throw new Error("IATI_FINGERPRINT_PEPPER_MUST_BE_AT_LEAST_32_BYTES");
  }
  // This is keyed pseudonymization for quota aggregation, not password storage.
  // The input is a high-entropy gateway API credential; HMAC-SHA-256 prevents
  // offline guessing without the separately managed 256-bit pepper.
  // CodeQL classifies all password-like inputs as password storage, but this
  // value is a keyed quota pseudonym and is never used for authentication.
  // codeql[js/insufficient-password-hash]

  return createHmac("sha256", pepper).update(value).digest("hex");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "_required");
  return value.trim();
}

function parseArguments(args) {
  const values = {};
  for (const arg of args) {
    if (!arg.startsWith("--")) continue;
    const index = arg.indexOf("=");
    if (index > 2) values[arg.slice(2, index)] = arg.slice(index + 1);
    else values[arg.slice(2)] = true;
  }
  return values;
}

function parseInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
}

async function claimSource(client, workerId) {
  await client.query("BEGIN");
  try {
    const result = await client.query(
      "SELECT s.*, st.cursor_start, st.next_run_at, st.last_success_at FROM iati_ingestion_sources s JOIN iati_ingestion_source_state st ON st.source_id = s.id WHERE s.active = true AND st.next_run_at <= now() AND (st.lease_expires_at IS NULL OR st.lease_expires_at < now()) ORDER BY st.next_run_at ASC, s.id ASC FOR UPDATE OF st SKIP LOCKED LIMIT 1"
    );
    const source = result.rows[0];
    if (!source) {
      await client.query("COMMIT");
      return null;
    }
    const runId = randomUUID();
    await client.query(
      "UPDATE iati_ingestion_source_state SET lease_owner = $2, lease_expires_at = now() + ($3 * interval '1 second'), last_run_at = now(), updated_at = now() WHERE source_id = $1",
      [source.id, workerId, WORKER_LEASE_SECONDS]
    );
    await client.query(
      "INSERT INTO iati_ingestion_runs (id, source_id, status, cursor_start) VALUES ($1,$2,'running',$3)",
      [runId, source.id, source.cursor_start]
    );
    await client.query("COMMIT");
    return { ...source, runId, workerId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function createRequest(client, source, runId, cursorStart, gatewayKeyFingerprint) {
  const result = await client.query(
    "INSERT INTO iati_ingestion_requests (source_id, run_id, requested_at, gateway_key_fingerprint, cursor_start, page_size, query_fingerprint) VALUES ($1,$2,now(),$3,$4,$5,$6) RETURNING id",
    [source.id, runId, gatewayKeyFingerprint, cursorStart, source.page_size, hash(source.query_text)]
  );
  return result.rows[0].id;
}

async function recordRequestResult(client, requestId, result, error) {
  await client.query(
    "INSERT INTO iati_ingestion_request_results (request_id, http_status, duration_ms, records_returned, error_code) VALUES ($1,$2,$3,$4,$5)",
    [requestId, result?.statusCode ?? error?.statusCode ?? null, result?.durationMs ?? null,
      result?.activities?.length ?? null, error?.code ?? null]
  );
}

async function persistActivity(client, source, runId, rawActivity, capturedAt) {
  const normalized = normalizeIatiActivity(rawActivity);
  const identifier = normalized.activity.identifier;
  const snapshotPayload = {
    ...normalized.activity,
    provenance: { ...normalized.provenance, capturedAt },
    limitations: normalized.limitations
  };
  const inserted = await client.query(
    "INSERT INTO iati_activity_snapshots (source_id, iati_identifier, content_sha256, raw_payload, normalized_activity, run_id) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6) ON CONFLICT (source_id, iati_identifier, content_sha256) DO NOTHING RETURNING id",
    [source.id, identifier, normalized.provenance.contentHash, JSON.stringify(rawActivity), JSON.stringify(snapshotPayload), runId]
  );
  let snapshotId = inserted.rows[0]?.id;
  if (!snapshotId) {
    const existing = await client.query(
      "SELECT id FROM iati_activity_snapshots WHERE source_id = $1 AND iati_identifier = $2 AND content_sha256 = $3",
      [source.id, identifier, normalized.provenance.contentHash]
    );
    snapshotId = existing.rows[0]?.id;
  }
  if (!snapshotId) throw new Error("IATI_SNAPSHOT_PERSISTENCE_FAILED");
  let transactionsInserted = 0;
  for (const transaction of normalized.activity.transactions) {
    const saved = await client.query(
      "INSERT INTO iati_funding_transactions (snapshot_id, source_transaction_index, transaction_type_code, funding_stage, transaction_date, value_date, amount, currency, provider_organization, receiver_organization, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11) ON CONFLICT (snapshot_id, source_transaction_index) DO NOTHING RETURNING id",
      [snapshotId, transaction.sourceTransactionIndex, transaction.transactionTypeCode, transaction.stage,
        transaction.transactionDate, transaction.valueDate, transaction.amount, transaction.currency,
        JSON.stringify(transaction.provider || {}), JSON.stringify(transaction.receiver || {}), transaction.description]
    );
    transactionsInserted += saved.rowCount;
  }
  return { inserted: inserted.rowCount === 1, transactionsInserted };
}

async function runClaimedSource(client, source, { apiKey, fetchImpl, now = () => Date.now() } = {}) {
  let cursor = source.cursor_start;
  let pages = 0;
  let seen = 0;
  let inserted = 0;
  let unchanged = 0;
  let transactionsInserted = 0;
  let complete = false;
  let deferredByQuota = false;
  const gatewayKeyFingerprint = fingerprintSecret(apiKey);
  const globalDailyLimit = parseInteger(process.env.IATI_DAILY_REQUEST_LIMIT, 500, 1, 1_000_000);
  const globalMinIntervalMs = parseInteger(process.env.IATI_MIN_REQUEST_INTERVAL_MS, 1000, 200, 3600000);
  try {
    while (pages < source.max_pages_per_run) {
      const lease = await client.query("UPDATE iati_ingestion_source_state SET lease_expires_at = now() + ($3 * interval '1 second'), updated_at = now() WHERE source_id = $1 AND lease_owner = $2 AND lease_expires_at > now() RETURNING source_id", [source.id, source.workerId, WORKER_LEASE_SECONDS]);
      if (!lease.rowCount) throw Object.assign(new Error("iati_source_lease_lost"), { code: "IATI_SOURCE_LEASE_LOST" });
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", ["iati-datastore-key:" + gatewayKeyFingerprint]);
      let page;
      let shouldDefer = false;
      try {
        const [globalQuota, sourceQuota] = await Promise.all([
          client.query(
            "SELECT count(*)::int AS calls, max(requested_at) AS last_request, min(requested_at) AS oldest_request FROM iati_ingestion_requests WHERE gateway_key_fingerprint = $1 AND requested_at >= now() - interval '1 day'",
            [gatewayKeyFingerprint]
          ),
          client.query(
            "SELECT count(*)::int AS calls, min(requested_at) AS oldest_request FROM iati_ingestion_requests WHERE source_id = $1 AND requested_at >= now() - interval '1 day'",
            [source.id]
          )
        ]);
        const globalStats = globalQuota.rows[0];
        const sourceStats = sourceQuota.rows[0];
        const quotaExceeded = globalStats.calls >= globalDailyLimit
          || sourceStats.calls >= source.daily_request_limit;
        if (quotaExceeded) {
          const oldest = globalStats.calls >= globalDailyLimit
            ? globalStats.oldest_request
            : sourceStats.oldest_request;
          const resumeAt = new Date(new Date(oldest).getTime() + 24 * 60 * 60 * 1000);
          await client.query(
            "UPDATE iati_ingestion_source_state SET cursor_start = $2, next_run_at = $3, lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'IATI_DAILY_REQUEST_LIMIT', updated_at = now() WHERE source_id = $1",
            [source.id, cursor, resumeAt]
          );
          shouldDefer = true;
        } else {
          const minimumIntervalMs = Math.max(globalMinIntervalMs, source.min_request_interval_ms);
          if (globalStats.last_request) {
            const waitMs = new Date(globalStats.last_request).getTime()
              + minimumIntervalMs - now();
            if (waitMs > 0) await sleep(waitMs);
          }
          const renewedLease = await client.query(
            "UPDATE iati_ingestion_source_state SET lease_expires_at = now() + ($3 * interval '1 second'), updated_at = now() WHERE source_id = $1 AND lease_owner = $2 RETURNING source_id",
            [source.id, source.workerId, WORKER_LEASE_SECONDS]
          );
          if (!renewedLease.rowCount) throw Object.assign(new Error("iati_source_lease_lost"), { code: "IATI_SOURCE_LEASE_LOST" });
          const requestId = await createRequest(client, source, source.runId, cursor, gatewayKeyFingerprint);
          try {
            page = await fetchIatiDatastorePage({
              apiKey, query: source.query_text, start: cursor, rows: source.page_size,
              fetchImpl, timeoutMs: REQUEST_TIMEOUT_MS, maxRetries: 0
            });
            await recordRequestResult(client, requestId, page, null);
          } catch (error) {
            await recordRequestResult(client, requestId, null, error);
            throw error;
          }
        }
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", ["iati-datastore-key:" + gatewayKeyFingerprint]);
      }
      if (shouldDefer) {
        deferredByQuota = true;
        break;
      }
      pages += 1;
      seen += page.activities.length;
      const capturedAt = new Date(now()).toISOString();
      for (const rawActivity of page.activities) {
        const result = await persistActivity(client, source, source.runId, rawActivity, capturedAt);
        if (result.inserted) inserted += 1;
        else unchanged += 1;
        transactionsInserted += result.transactionsInserted;
      }
      cursor += page.activities.length;
      await client.query(
        "UPDATE iati_ingestion_runs SET pages_processed = $2, records_seen = $3, records_inserted = $4, records_unchanged = $5, transactions_inserted = $6, next_cursor_start = $7 WHERE id = $1",
        [source.runId, pages, seen, inserted, unchanged, transactionsInserted, cursor]
      );
      complete = page.total !== null
        ? cursor >= page.total
        : page.activities.length < source.page_size;
      if (complete) break;
      if (page.activities.length === 0) break;
    }
    const status = deferredByQuota ? "quota_deferred" : complete ? "succeeded" : "partial";
    const nextRunAt = deferredByQuota
      ? null
      : new Date(now() + (complete ? source.interval_seconds * 1000 : 30_000));
    await client.query(
      "UPDATE iati_ingestion_runs SET status = $2, finished_at = now(), next_cursor_start = $3 WHERE id = $1",
      [source.runId, status, complete ? null : cursor]
    );
    await client.query(
      "UPDATE iati_ingestion_source_state SET cursor_start = $2, next_run_at = coalesce($3, next_run_at), lease_owner = NULL, lease_expires_at = NULL, last_success_at = CASE WHEN $4 THEN now() ELSE last_success_at END, last_error_code = CASE WHEN $5 THEN 'IATI_DAILY_REQUEST_LIMIT' ELSE NULL END, updated_at = now() WHERE source_id = $1 AND lease_owner = $6",
      [source.id, complete ? 0 : cursor, nextRunAt, complete, deferredByQuota, source.workerId]
    );
    return { sourceKey: source.source_key, status, pages, seen, inserted, unchanged, transactionsInserted, cursor };
  } catch (error) {
    await client.query(
      "UPDATE iati_ingestion_runs SET status = 'failed', finished_at = now(), failure_code = $2, next_cursor_start = $3 WHERE id = $1",
      [source.runId, String(error?.code || "IATI_INGESTION_FAILED").slice(0, 120), cursor]
    );
    await client.query(
      "UPDATE iati_ingestion_source_state SET cursor_start = $2, next_run_at = now() + interval '15 minutes', lease_owner = NULL, lease_expires_at = NULL, last_error_code = $3, updated_at = now() WHERE source_id = $1 AND lease_owner = $4",
      [source.id, cursor, String(error?.code || "IATI_INGESTION_FAILED").slice(0, 120), source.workerId]
    );
    return { sourceKey: source.source_key, status: "failed", failureCode: error?.code || "IATI_INGESTION_FAILED", cursor };
  }
}

export async function runIatiSyncOnce({ client, apiKey, fetchImpl = globalThis.fetch, workerId = randomUUID() } = {}) {
  if (!client || typeof client.query !== "function") throw new TypeError("A PostgreSQL client is required");
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError("IATI_DATASTORE_API_KEY is required");
  // Validate all required secrets before claiming a source or creating a run,
  // so a misconfigured deployment cannot leave a durable run stuck in "running".
  fingerprintSecret(apiKey);
  const results = [];
  for (let count = 0; count < 25; count += 1) {
    const source = await claimSource(client, workerId);
    if (!source) break;
    results.push(await runClaimedSource(client, source, { apiKey, fetchImpl }));
  }
  return results;
}

async function addSource(client, args) {
  const sourceKey = String(args.key || "").trim();
  const publisherName = String(args.publisher || "").trim();
  const queryText = String(args.query || "").trim();
  if (!/^[a-z0-9][a-z0-9._-]{2,100}$/.test(sourceKey)
    || publisherName.length < 2 || publisherName.length > 240
    || !queryText || queryText.length > 2_000) {
    throw new TypeError("Provide --key, --publisher, and --query with valid bounded values");
  }
  const pageSize = parseInteger(args["page-size"], 250, 1, 1000);
  const maxPages = parseInteger(args["max-pages"], 10, 1, 100);
  const interval = parseInteger(args["interval-seconds"], 86400, 300, 2592000);
  const minInterval = parseInteger(args["min-request-interval-ms"], 1000, 200, 3600000);
  const dailyLimit = parseInteger(args["daily-request-limit"], 500, 1, 1000000);
  const active = args.active === true || args.active === "true";
  await client.query("BEGIN");
  try {
    const source = await client.query(
      "INSERT INTO iati_ingestion_sources (source_key, publisher_name, query_text, page_size, max_pages_per_run, interval_seconds, min_request_interval_ms, daily_request_limit, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (source_key) DO UPDATE SET publisher_name = EXCLUDED.publisher_name, query_text = EXCLUDED.query_text, page_size = EXCLUDED.page_size, max_pages_per_run = EXCLUDED.max_pages_per_run, interval_seconds = EXCLUDED.interval_seconds, min_request_interval_ms = EXCLUDED.min_request_interval_ms, daily_request_limit = EXCLUDED.daily_request_limit, active = EXCLUDED.active, updated_at = now() RETURNING id, source_key, active",
      [sourceKey, publisherName, queryText, pageSize, maxPages, interval, minInterval, dailyLimit, active]);
    const state = await client.query("SELECT lease_expires_at FROM iati_ingestion_source_state WHERE source_id = $1 FOR UPDATE", [source.rows[0].id]);
    if (state.rows[0]?.lease_expires_at && new Date(state.rows[0].lease_expires_at).getTime() > Date.now()) {
      throw new Error("IATI_SOURCE_HAS_ACTIVE_INGESTION_LEASE");
    }
    await client.query(
      "INSERT INTO iati_ingestion_source_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO UPDATE SET cursor_start = 0, next_run_at = now(), lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL, updated_at = now()",
      [source.rows[0].id]);
    await client.query("COMMIT");
    return source.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function main() {
  const command = process.argv[2] || "run-once";
  const databaseUrl = command === "add-source"
    ? requiredEnvironment("IATI_INGESTION_ADMIN_DATABASE_URL")
    : requiredEnvironment("IATI_INGESTION_DATABASE_URL");
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const client = await pool.connect();
    try {
      if (command === "add-source") {
        const source = await addSource(client, parseArguments(process.argv.slice(3)));
        process.stdout.write(JSON.stringify(source) + "\n");
        return;
      }
      const apiKey = requiredEnvironment("IATI_DATASTORE_API_KEY");
      if (command === "run-once") {
        const results = await runIatiSyncOnce({ client, apiKey });
        process.stdout.write(JSON.stringify(results) + "\n");
        return;
      }
      if (command === "serve") {
        process.stdout.write("IATI ingestion scheduler started\n");
        while (true) {
          try {
            const results = await runIatiSyncOnce({ client, apiKey });
            if (results.length) process.stdout.write(JSON.stringify(results) + "\n");
          } catch (error) {
            process.stderr.write(String(error?.code || error?.message || "IATI_SCHEDULER_ERROR") + "\n");
          }
          await sleep(DEFAULT_INTERVAL_MS);
        }
      }
      throw new TypeError("Command must be add-source, run-once, or serve");
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.code || error?.message || "IATI_SCHEDULER_FAILED") + "\n");
    process.exitCode = 1;
  });
}
