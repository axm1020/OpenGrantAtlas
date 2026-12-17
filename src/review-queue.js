import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const REVIEW_DECISIONS = new Set(["reviewed", "dismissed", "reopened"]);

function boundedInteger(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function validateReviewInput({ opportunityId, reviewer, decision, notes = "", expectedSnapshotId, idempotencyKey }) {
  if (typeof opportunityId !== "string" || !opportunityId.trim() || opportunityId.length > 100) {
    throw new TypeError("A valid opportunity ID is required");
  }
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.trim().length > 255) {
    throw new TypeError("A reviewer identity of 1-255 characters is required");
  }
  if (!REVIEW_DECISIONS.has(decision)) throw new TypeError("Decision must be reviewed, dismissed, or reopened");
  if (typeof notes !== "string" || notes.length > 4000) throw new TypeError("Review notes must not exceed 4,000 characters");
  if (decision !== "reopened" && !notes.trim()) throw new TypeError("A review decision requires non-empty notes");
  if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    throw new TypeError("A UUID idempotency key is required");
  }
  if (expectedSnapshotId !== undefined && (typeof expectedSnapshotId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(expectedSnapshotId))) {
    throw new TypeError("Expected source snapshot ID must be a UUID");
  }
  return { opportunityId: opportunityId.trim(), reviewer: reviewer.trim(), decision, notes: notes.trim(), expectedSnapshotId, idempotencyKey };
}

function buildQueueFilters({ reason, sourceHealth, verification, q } = {}) {
  const conditions = ["opportunity.source_review_status = 'pending'"];
  const values = [];
  const add = (column, value) => {
    values.push(value);
    conditions.push(column + " = $" + values.length);
  };
  if (reason !== undefined && reason !== "") {
    if (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(reason)) throw new TypeError("Invalid source review reason filter");
    add("opportunity.source_review_reason", reason);
  }
  if (sourceHealth !== undefined && sourceHealth !== "") {
    if (!["reachable", "unreachable", "blocked", "unsupported_content"].includes(sourceHealth)) throw new TypeError("Invalid source health filter");
    add("opportunity.source_health_status", sourceHealth);
  }
  if (verification !== undefined && verification !== "") {
    if (!["unverified", "verified", "stale", "disputed"].includes(verification)) throw new TypeError("Invalid verification filter");
    add("opportunity.verification_status", verification);
  }
  if (q !== undefined && q !== "") {
    if (typeof q !== "string" || q.trim().length < 2 || q.trim().length > 120) throw new TypeError("Search query must contain 2-120 characters");
    values.push("%" + q.trim() + "%");
    conditions.push("(opportunity.name ILIKE $" + values.length + " OR opportunity.source_url ILIKE $" + values.length + ")");
  }
  return { where: conditions.join(" AND "), values };
}

export async function listSourceReviewQueue(pool, { limit = 50, offset = 0, ...filters } = {}) {
  const safeLimit = boundedInteger(limit, 50, 1, 100);
  const safeOffset = boundedInteger(offset, 0, 0, 1_000_000);
  const built = buildQueueFilters(filters);
  const result = await pool.query(
    "SELECT opportunity.id, opportunity.external_id, opportunity.name, " +
    "opportunity.source_url, opportunity.verification_status, " +
    "opportunity.source_health_status, opportunity.source_review_status, " +
    "opportunity.source_review_reason, opportunity.next_review_at, " +
    "opportunity.last_source_check_at, latest.id AS latest_snapshot_id, " +
    "latest.captured_at AS latest_snapshot_at " +
    "FROM opportunities opportunity " +
    "LEFT JOIN LATERAL (SELECT id, captured_at FROM opportunity_snapshots " +
    "WHERE opportunity_id = opportunity.id ORDER BY captured_at DESC, id DESC LIMIT 1) latest ON true " +
    "WHERE " + built.where +
    " ORDER BY opportunity.next_review_at ASC NULLS FIRST, opportunity.id ASC " +
    "LIMIT $" + (built.values.length + 1) + " OFFSET $" + (built.values.length + 2),
    [...built.values, safeLimit, safeOffset]
  );
  return result.rows;
}

export async function countSourceReviewQueue(pool, filters = {}) {
  const built = buildQueueFilters(filters);
  const result = await pool.query(
    "SELECT count(*)::int AS count FROM opportunities opportunity WHERE " + built.where,
    built.values
  );
  return result.rows[0]?.count ?? 0;
}

export async function decideSourceReview(pool, input) {
  const review = validateReviewInput(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query(
      `SELECT id, source_review_status, source_review_reason
         FROM opportunities
        WHERE id::text = $1 OR external_id = $1
        ORDER BY id ASC
        LIMIT 1
        FOR UPDATE`,
      [review.opportunityId]
    );
    const opportunity = selected.rows[0];
    if (!opportunity) {
      const error = new Error("opportunity_not_found");
      error.code = "OPPORTUNITY_NOT_FOUND";
      throw error;
    }
    const previousRequest = await client.query(
      `SELECT opportunity_id, source_snapshot_id, reviewer, decision, notes
         FROM opportunity_review_events
        WHERE request_id = $1
        LIMIT 1`,
      [review.idempotencyKey]
    );
    if (previousRequest.rows[0]) {
      const previous = previousRequest.rows[0];
      if (previous.opportunity_id !== opportunity.id ||
          previous.reviewer !== review.reviewer ||
          previous.decision !== review.decision ||
          previous.notes !== review.notes ||
          (review.expectedSnapshotId !== undefined && previous.source_snapshot_id !== review.expectedSnapshotId)) {
        const error = new Error("idempotency_key_reused_with_different_request");
        error.code = "IDEMPOTENCY_KEY_REUSED";
        throw error;
      }
      await client.query("COMMIT");
      return {
        opportunityId: opportunity.id,
        status: review.decision === "reopened" ? "pending" : review.decision,
        reviewer: review.reviewer,
        decision: review.decision,
        snapshotId: previous.source_snapshot_id,
        replayed: true
      };
    }
    if (review.decision === "reopened" && !["reviewed", "dismissed"].includes(opportunity.source_review_status)) {
      const error = new Error("only_completed_reviews_can_be_reopened");
      error.code = "INVALID_REVIEW_TRANSITION";
      throw error;
    }
    if (review.decision !== "reopened" && opportunity.source_review_status !== "pending") {
      const error = new Error("opportunity_is_not_pending_review");
      error.code = "INVALID_REVIEW_TRANSITION";
      throw error;
    }
    const snapshot = await client.query(
      `SELECT id FROM opportunity_snapshots
        WHERE opportunity_id = $1
        ORDER BY captured_at DESC, id DESC
        LIMIT 1`,
      [opportunity.id]
    );
    const snapshotId = snapshot.rows[0]?.id ?? null;
    if (review.expectedSnapshotId !== undefined && review.expectedSnapshotId !== snapshotId) {
      const error = new Error("source_snapshot_changed_since_review_load");
      error.code = "SOURCE_SNAPSHOT_CHANGED";
      throw error;
    }
    await client.query(
      `INSERT INTO opportunity_review_events
        (opportunity_id, source_snapshot_id, reviewer, decision, reason, notes, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [opportunity.id, snapshotId, review.reviewer, review.decision,
        opportunity.source_review_reason, review.notes, review.idempotencyKey]
    );
    const status = review.decision === "reopened" ? "pending" : review.decision;
    await client.query(
      `UPDATE opportunities
          SET source_review_status = $2,
              source_reviewed_by = CASE WHEN $2 = 'pending' THEN NULL ELSE $3 END,
              source_reviewed_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END,
              source_review_notes = CASE WHEN $2 = 'pending' THEN '' ELSE $4 END
        WHERE id = $1`,
      [opportunity.id, status, review.reviewer, review.notes]
    );
    await client.query("COMMIT");
    return { opportunityId: opportunity.id, status, reviewer: review.reviewer, decision: review.decision, snapshotId };
  } catch (error) {
    if (error.code === "23505" && error.constraint === "opportunity_review_events_request_id_uidx") {
      error.code = "IDEMPOTENCY_KEY_REUSED";
    }
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!process.env.DATABASE_REVIEW_URL) {
    throw new Error("DATABASE_REVIEW_URL is required for the least-privilege human review workflow");
  }
  const [command, ...args] = process.argv.slice(2);
  const pool = new Pool({
    connectionString: process.env.DATABASE_REVIEW_URL,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: "opengrant-atlas-human-review"
  });
  try {
    if (command === "list") {
      const limit = args[0] === undefined ? 50 : Number(args[0]);
      const rows = await listSourceReviewQueue(pool, { limit });
      process.stdout.write(JSON.stringify({ count: rows.length, items: rows }, null, 2) + "\n");
      return;
    }
    if (command === "decide") {
      const [opportunityId, decision, reviewer, ...noteParts] = args;
      const normalizedDecision = decision === "reopen" ? "reopened" : decision;
      const result = await decideSourceReview(pool, {
        opportunityId, decision: normalizedDecision, reviewer, notes: noteParts.join(" "), idempotencyKey: randomUUID()
      });
      process.stdout.write(JSON.stringify(result) + "\n");
      return;
    }
    throw new Error("Usage: node src/review-queue.js list [limit] | decide <opportunity-id> <reviewed|dismissed|reopen> <reviewer> <notes>");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    process.stderr.write(`source_review_failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
