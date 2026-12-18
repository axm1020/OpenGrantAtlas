import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import https from "node:https";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { extractSourceCandidates } from "./source-extraction.js";

const MAX_BODY_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

export function isPublicIpv4(value) {
  if (isIP(value) !== 4) return false;
  const octets = value.split(".").map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a,b] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 192 && b === 88 && octets[2] === 99) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && octets[2] === 100))) return false;
  if (a === 203 && b === 0 && octets[2] === 113) return false;
  if (a === 255) return false;
  return true;
}

export function validateSourceUrl(value) {
  let url;
  try { url = new URL(value); }
  catch { throw new Error("invalid_source_url"); }
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.port && url.port !== "443") || isIP(url.hostname) ||
      ["localhost", ".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".onion"]
        .some(suffix => suffix.startsWith(".")
          ? url.hostname.endsWith(suffix)
          : url.hostname === suffix)) {
    throw new Error("source_url_not_allowed");
  }
  url.port = "";
  url.hash = "";
  return url;
}

export async function resolvePublicIpv4(hostname, lookup = dnsLookup) {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  const ipv4 = addresses.filter(entry => entry.family === 4);
  if (!ipv4.length || ipv4.some(entry => !isPublicIpv4(entry.address))) {
    throw new Error("source_host_resolves_to_non_public_address");
  }
  return ipv4[0].address;
}

function requestPinned(url, address, validators = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: "GET",
      agent: false,
      servername: url.hostname,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
        "user-agent": "OpenGrantAtlas-SourceMonitor/1.0",
        "accept-encoding": "identity",
        ...(typeof validators.etag === "string" && validators.etag.length <= 512 && !/[\r\n\x00-\x1f]/.test(validators.etag)
          ? { "if-none-match": validators.etag } : {}),
        ...(typeof validators.lastModified === "string" && validators.lastModified.length <= 128 && !/[\r\n\x00-\x1f]/.test(validators.lastModified)
          ? { "if-modified-since": validators.lastModified } : {})
      },
      lookup: (_hostname, _options, callback) => callback(null, address, 4)
    }, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          response.destroy(new Error("source_response_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
      response.on("error", reject);
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error("source_request_timeout")));
    request.once("error", reject);
    request.end();
  });
}

export async function fetchOfficialSource(value, {
  lookup = dnsLookup,
  request = requestPinned,
  validators = {}
} = {}) {
  let current = validateSourceUrl(value);
  let requestValidators = validators;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const address = await resolvePublicIpv4(current.hostname, lookup);
    const response = await request(current, address, requestValidators);
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.location;
      if (!location || redirects === MAX_REDIRECTS) throw new Error("source_redirect_limit");
      const next = validateSourceUrl(new URL(location, current).href);
      if (next.hostname !== current.hostname) throw new Error("cross_host_redirect_blocked");
      current = next;
      requestValidators = {};
      continue;
    }
    const contentType = String(response.headers["content-type"] || "").toLowerCase();
    if (response.status === 304) {
      return { status: 304, contentType, body: response.body, finalUrl: current.href,
        reachable: true, unchanged: true, unsupportedContent: false, headers: response.headers };
    }
    if (response.status < 200 || response.status >= 300) {
      return { status: response.status, contentType, body: response.body, finalUrl: current.href, reachable: false };
    }
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)(;|$)/.test(contentType)) {
      return { status: response.status, contentType, body: response.body, finalUrl: current.href, reachable: true, unsupportedContent: true };
    }
    return { status: response.status, contentType, body: response.body, finalUrl: current.href, reachable: true, unsupportedContent: false };
  }
  throw new Error("source_redirect_limit");
}

function sourceFailureClass(error) {
  const code = String(error?.message || "");
  const policyFailures = new Set([
    "invalid_source_url",
    "source_url_not_allowed",
    "source_host_resolves_to_non_public_address",
    "cross_host_redirect_blocked",
    "source_redirect_limit",
    "source_response_too_large"
  ]);
  if (policyFailures.has(code)) return "blocked";
  return "unreachable";
}

function buildCandidateExtraction(sourceText, fetched) {
  if (!fetched.reachable || fetched.unsupportedContent) {
    return {
      schemaVersion: "source-candidates-v1",
      candidateCount: 0,
      candidates: [],
      skippedReason: fetched.unsupportedContent ? "unsupported_content" : "source_not_reachable"
    };
  }
  try {
    return extractSourceCandidates(sourceText);
  } catch {
    // Candidate extraction is advisory and must never turn a successful source
    // reachability check into a failed monitor run.
    return {
      schemaVersion: "source-candidates-v1",
      candidateCount: 0,
      candidates: [],
      skippedReason: "extraction_failed"
    };
  }
}

export async function verifyDueSources(pool, { limit = 50, fetcher = fetchOfficialSource } = {}) {
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const due = await pool.query(
    `SELECT id, source_url
       FROM opportunities
      WHERE next_review_at IS NULL OR next_review_at <= now()
      ORDER BY next_review_at ASC NULLS FIRST, id ASC
      LIMIT $1`,
    [safeLimit]
  );
  const results = [];
  for (const opportunity of due.rows) {
    const checkStartedAt = new Date();
    try {
      const previousResult = await pool.query(
        `SELECT content_hash, source_url, extracted_content FROM opportunity_snapshots
          WHERE opportunity_id = $1 AND extraction_version = 'http-check-v1'
          ORDER BY captured_at DESC, id DESC LIMIT 1`,
        [opportunity.id]
      );
      const previousSnapshot = previousResult.rows[0] ?? null;
      const previousContent = previousSnapshot?.extracted_content && typeof previousSnapshot.extracted_content === "object"
        ? previousSnapshot.extracted_content : {};
      const sameRequestedResource = previousContent.requestedUrl === opportunity.source_url;
      const validators = sameRequestedResource ? {
        etag: typeof previousContent.etag === "string" ? previousContent.etag : null,
        lastModified: typeof previousContent.lastModified === "string" ? previousContent.lastModified : null
      } : {};
      const fetched = await fetcher(opportunity.source_url, { validators });
      if (fetched.unchanged && !previousSnapshot) throw new Error("source_304_without_snapshot");
      const contentHash = fetched.unchanged
        ? previousSnapshot.content_hash
        : createHash("sha256").update(fetched.body).digest("hex");
      const sourceText = fetched.body.toString("utf8");
      const preview = sourceText.slice(0, 20_000);
      const snapshot = {
        requestedUrl: opportunity.source_url,
        finalUrl: fetched.finalUrl,
        httpStatus: fetched.status,
        contentType: fetched.contentType,
        etag: fetched.headers?.etag || validators.etag,
        lastModified: fetched.headers?.["last-modified"] || validators.lastModified,
        bodyPreview: preview,
        candidateExtraction: buildCandidateExtraction(sourceText, fetched),
        checkedAt: new Date().toISOString()
      };
      const sourceChanged = Boolean(previousSnapshot && previousSnapshot.content_hash !== contentHash);
      const verificationExpired = !fetched.reachable || fetched.unsupportedContent;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `opportunity-source-refresh:${opportunity.id}`
        ]);
        const newestSnapshot = await client.query(
          `SELECT opportunity.last_source_check_at, snapshot.captured_at
             FROM opportunities opportunity
             LEFT JOIN LATERAL (
               SELECT captured_at FROM opportunity_snapshots
                WHERE opportunity_id = opportunity.id
                ORDER BY captured_at DESC, id DESC LIMIT 1
             ) snapshot ON true
            WHERE opportunity.id = $1`,
          [opportunity.id]
        );
        const newestCheckAt = newestSnapshot.rows[0]?.last_source_check_at
          ? new Date(newestSnapshot.rows[0].last_source_check_at).getTime() : 0;
        const newestSnapshotAt = newestSnapshot.rows[0]?.captured_at
          ? new Date(newestSnapshot.rows[0].captured_at).getTime() : 0;
        if (newestCheckAt > checkStartedAt.getTime() || newestSnapshotAt > checkStartedAt.getTime()) {
          await client.query("COMMIT");
          results.push({ id: opportunity.id, skipped: true, reason: "superseded_source_check" });
          continue;
        }
        await client.query(
          `UPDATE opportunities
              SET source_health_status = $2,
                  last_source_check_at = now(),
                  last_source_http_status = $3,
                  verification_status = CASE
                    WHEN $4 OR $5 THEN 'stale'
                    ELSE verification_status
                  END,
                  last_verified_at = CASE
                    WHEN $4 OR $5 THEN NULL
                    ELSE last_verified_at
                  END,
                  next_review_at = now() + CASE
                    WHEN $4 OR $5 OR $2 <> 'reachable' THEN interval '1 day'
                    ELSE interval '7 days'
                  END,
                  source_review_status = CASE
                    WHEN $4 THEN 'pending'
                    WHEN $5 THEN 'pending'
                    ELSE source_review_status
                  END,
                  source_review_reason = CASE
                    WHEN $4 THEN 'source_changed'
                    WHEN $5 AND $2 = 'unsupported_content' THEN 'unsupported_content'
                    WHEN $5 THEN 'source_unreachable'
                    ELSE source_review_reason
                  END,
                  source_reviewed_by = CASE WHEN $4 OR $5 THEN NULL ELSE source_reviewed_by END,
                  source_reviewed_at = CASE WHEN $4 OR $5 THEN NULL ELSE source_reviewed_at END,
                  source_review_notes = CASE WHEN $4 OR $5 THEN '' ELSE source_review_notes END
            WHERE id = $1`,
          [opportunity.id,
            fetched.reachable ? (fetched.unsupportedContent ? "unsupported_content" : "reachable") : "unreachable",
            fetched.status, sourceChanged, verificationExpired]
        );
        if (sourceChanged || verificationExpired) {
          await client.query(
            "UPDATE opportunity_signals SET is_current = false WHERE opportunity_id = $1 AND is_current = true",
            [opportunity.id]
          );
        }
        if (!fetched.unchanged) {
          const insertedSnapshot = await client.query(
            `INSERT INTO opportunity_snapshots
              (opportunity_id, content_hash, source_url, extracted_content, extraction_version)
             VALUES ($1,$2,$3,$4::jsonb,'http-check-v1')
             ON CONFLICT (opportunity_id, content_hash) DO NOTHING
             RETURNING id`,
            [opportunity.id, contentHash, fetched.finalUrl, JSON.stringify(snapshot)]
          );
          const snapshotId = insertedSnapshot.rows[0]?.id ?? (await client.query(
            "SELECT id FROM opportunity_snapshots WHERE opportunity_id = $1 AND content_hash = $2",
            [opportunity.id, contentHash]
          )).rows[0]?.id;
          if (!snapshotId) throw new Error("source_snapshot_persistence_failed");
          const extraction = snapshot.candidateExtraction;
          if (Array.isArray(extraction?.candidates) && extraction.sourceTextSha256) {
            for (const candidate of extraction.candidates) {
              await client.query(
                `INSERT INTO opportunity_signal_candidates
                  (opportunity_id, source_snapshot_id, field, candidate_value, evidence_excerpt,
                   extraction_method, extraction_version, source_content_hash, source_text_sha256)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                 ON CONFLICT (source_snapshot_id, field, candidate_value) DO NOTHING`,
                [opportunity.id, snapshotId, candidate.field, candidate.candidateValue,
                  candidate.evidenceExcerpt, candidate.extractionMethod, extraction.schemaVersion,
                  contentHash, extraction.sourceTextSha256]
              );
            }
          }
        }
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      } finally {
        client.release();
      }
      results.push({ id: opportunity.id, status: fetched.status, reachable: fetched.reachable,
        unchanged: fetched.unchanged === true, sourceChanged });
    } catch (error) {
      const failureClass = sourceFailureClass(error);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `opportunity-source-refresh:${opportunity.id}`
        ]);
        const latestCheck = await client.query(
          `SELECT last_source_check_at FROM opportunities WHERE id = $1`,
          [opportunity.id]
        );
        const latestCheckAt = latestCheck.rows[0]?.last_source_check_at
          ? new Date(latestCheck.rows[0].last_source_check_at).getTime() : 0;
        if (latestCheckAt > checkStartedAt.getTime()) {
          await client.query("COMMIT");
          results.push({ id: opportunity.id, skipped: true, reason: "superseded_source_check" });
          continue;
        }
        await client.query(
          "UPDATE opportunity_signals SET is_current = false WHERE opportunity_id = $1 AND is_current = true",
          [opportunity.id]
        );
        await client.query(
          `UPDATE opportunities
              SET source_health_status = $2,
                  last_source_check_at = now(),
                  last_source_http_status = NULL,
                  verification_status = CASE WHEN verification_status = 'verified' THEN 'stale' ELSE verification_status END,
                  last_verified_at = CASE WHEN verification_status = 'verified' THEN NULL ELSE last_verified_at END,
                  next_review_at = now() + interval '1 day',
                  source_review_status = 'pending',
                  source_review_reason = CASE WHEN $2 = 'blocked' THEN 'source_blocked' ELSE 'source_unreachable' END,
                  source_reviewed_by = NULL,
                  source_reviewed_at = NULL,
                  source_review_notes = ''
            WHERE id = $1`,
          [opportunity.id, failureClass]
        );
        await client.query("COMMIT");
      } catch (failureUpdateError) {
        try { await client.query("ROLLBACK"); } catch {}
        throw failureUpdateError;
      } finally {
        client.release();
      }
      results.push({ id: opportunity.id, error: error.message, failureClass, reachable: false });
    }
  }
  return { checked: results.length, results };
}

async function main() {
  if (!process.env.DATABASE_MONITOR_URL) {
    throw new Error("DATABASE_MONITOR_URL is required for the least-privilege source monitor");
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_MONITOR_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
    application_name: "opengrant-atlas-source-monitor"
  });
  try {
    const result = await verifyDueSources(pool);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    process.stderr.write(`source_monitor_failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
