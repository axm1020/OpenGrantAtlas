import test from "node:test";
import assert from "node:assert/strict";
import { countSourceReviewQueue, decideSourceReview, listSourceReviewQueue } from "../src/review-queue.js";

function reviewPool({ status = "pending", found = true, snapshotId = "snapshot-1" } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, source_review_status")) {
        return { rows: found ? [{ id: "opp-1", source_review_status: status, source_review_reason: "source_changed" }] : [] };
      }
      if (sql.includes("SELECT id FROM opportunity_snapshots")) return { rows: [{ id: snapshotId }] };
      if (sql.includes("WHERE request_id = $1")) return { rows: [] };
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", params: [] }); }
  };
  return {
    calls,
    pool: {
      async connect() { return client; },
      async query(sql, params = []) {
        calls.push({ sql, params });
        if (sql.includes("WHERE request_id = $1")) return { rows: [] };
        return { rows: [{ id: "opp-1", source_review_status: "pending" }] };
      }
    }
  };
}

test("lists only pending human review items with bounded pagination", async () => {
  const { pool, calls } = reviewPool();
  const rows = await listSourceReviewQueue(pool, { limit: 500, offset: -1 });
  assert.equal(rows.length, 1);
  assert.deepEqual(calls[0].params, [100, 0]);
  assert.match(calls[0].sql, /source_review_status = 'pending'/);
  assert.match(calls[0].sql, /opportunity_snapshots/);
});

test("records a human review decision against the latest immutable source snapshot", async () => {
  const { pool, calls } = reviewPool();
  const result = await decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099",
    reviewer: "curator@example.org",
    decision: "reviewed",
    notes: "Compared the official call page with the stored catalogue facts."
  });
  assert.equal(result.status, "reviewed");
  assert.equal(result.snapshotId, "snapshot-1");
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO opportunity_review_events")));
  assert.ok(calls.some(call => call.sql.includes("UPDATE opportunities")));
  assert.equal(calls.at(-2).sql, "COMMIT");
  const update = calls.find(call => call.sql.includes("UPDATE opportunities"));
  assert.equal(update.params[1], "reviewed");
  assert.equal(update.params[2], "curator@example.org");
});

test("does not allow review decisions to skip the pending state", async () => {
  const { pool, calls } = reviewPool({ status: "dismissed" });
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099", reviewer: "curator", decision: "reviewed", notes: "Checked"
  }), error => error.code === "INVALID_REVIEW_TRANSITION");
  assert.ok(calls.some(call => call.sql === "ROLLBACK"));
  assert.ok(!calls.some(call => call.sql.includes("INSERT INTO opportunity_review_events")));
});

test("reopening a completed review returns it to pending without changing factual verification", async () => {
  const { pool, calls } = reviewPool({ status: "reviewed" });
  const result = await decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099", reviewer: "curator", decision: "reopened", notes: "New source change"
  });
  assert.equal(result.status, "pending");
  const update = calls.find(call => call.sql.includes("UPDATE opportunities"));
  assert.equal(update.params[1], "pending");
  assert.match(update.sql, /source_reviewed_at = CASE WHEN \$2 = 'pending' THEN NULL/);
});

test("requires reviewer identity, a supported decision, and notes for completed decisions", async () => {
  const { pool } = reviewPool();
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099", reviewer: "", decision: "reviewed", notes: "ok"
  }), /reviewer identity/);
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099", reviewer: "curator", decision: "reviewed", notes: ""
  }), /non-empty notes/);
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099", reviewer: "curator", decision: "approve", notes: "ok"
  }), /Decision must be/);
});

test("curator queue applies parameterized reason, source health, verification and text filters consistently", async () => {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      return { rows: sql.includes("count(*)") ? [{ count: 4 }] : [{ id: "opp-1" }] };
    }
  };
  const filters = {
    reason: "source_changed",
    sourceHealth: "reachable",
    verification: "stale",
    q: "Climate Fund"
  };
  const rows = await listSourceReviewQueue(pool, { ...filters, limit: 10, offset: 20 });
  const count = await countSourceReviewQueue(pool, filters);
  assert.equal(rows.length, 1);
  assert.equal(count, 4);
  assert.deepEqual(calls[0].params, ["source_changed", "reachable", "stale", "%Climate Fund%", 10, 20]);
  assert.deepEqual(calls[1].params, ["source_changed", "reachable", "stale", "%Climate Fund%"]);
  assert.match(calls[0].sql, /source_review_reason = \$1/);
  assert.match(calls[0].sql, /source_health_status = \$2/);
  assert.match(calls[0].sql, /verification_status = \$3/);
  assert.match(calls[0].sql, /ILIKE \$4/);
  assert.match(calls[1].sql, /source_review_status = 'pending'/);
});

test("curator queue rejects unsupported filter values and unbounded search terms", async () => {
  const pool = { async query() { throw new Error("query_must_not_run"); } };
  await assert.rejects(() => listSourceReviewQueue(pool, { sourceHealth: "healthy" }), /Invalid source health/);
  await assert.rejects(() => countSourceReviewQueue(pool, { verification: "approved" }), /Invalid verification/);
  await assert.rejects(() => listSourceReviewQueue(pool, { reason: "source changed; DROP TABLE opportunities" }), /Invalid source review reason/);
  await assert.rejects(() => listSourceReviewQueue(pool, { q: "x" }), /2-120 characters/);
});

test("rejects a curator decision when the official source snapshot changed after the review was opened", async () => {
  const latestSnapshotId = "123e4567-e89b-42d3-a456-426614174000";
  const { pool, calls } = reviewPool({ snapshotId: latestSnapshotId });
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099",
    reviewer: "curator",
    decision: "reviewed",
    notes: "Reviewed the previously loaded source evidence.",
    expectedSnapshotId: "123e4567-e89b-42d3-a456-426614174001"
  }), error => error.code === "SOURCE_SNAPSHOT_CHANGED");
  assert.ok(calls.some(call => call.sql === "ROLLBACK"));
  assert.ok(!calls.some(call => call.sql.includes("INSERT INTO opportunity_review_events")));
  assert.ok(!calls.some(call => call.sql.includes("UPDATE opportunities")));
});

test("validates the expected immutable source snapshot identifier", async () => {
  const { pool, calls } = reviewPool();
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099",
    reviewer: "curator",
    decision: "reviewed",
    notes: "Review notes",
    expectedSnapshotId: "not-a-uuid"
  }), /Expected source snapshot ID must be a UUID/);
  assert.equal(calls.length, 0);
});

test("requires a UUID idempotency key before opening a database transaction", async () => {
  const { pool, calls } = reviewPool();
  await assert.rejects(() => decideSourceReview(pool, {
    opportunityId: "opp-1",
    reviewer: "curator",
    decision: "reviewed",
    notes: "Reviewed official source.",
    expectedSnapshotId: "123e4567-e89b-42d3-a456-426614174000",
    idempotencyKey: "not-a-uuid"
  }), /UUID idempotency key/);
  assert.equal(calls.length, 0);
});

test("replays an identical curator decision without creating a second audit event", async () => {
  const key = "123e4567-e89b-42d3-a456-426614174099";
  const snapshot = "123e4567-e89b-42d3-a456-426614174000";
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, source_review_status")) return { rows: [{ id: "opp-1", source_review_status: "reviewed", source_review_reason: "source_changed" }] };
      if (sql.includes("WHERE request_id = $1")) return { rows: [{ opportunity_id: "opp-1", source_snapshot_id: snapshot, reviewer: "curator", decision: "reviewed", notes: "Reviewed official source." }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const result = await decideSourceReview(pool, {
    opportunityId: "opp-1", reviewer: "curator", decision: "reviewed",
    notes: "Reviewed official source.", expectedSnapshotId: snapshot, idempotencyKey: key
  });
  assert.equal(result.replayed, true);
  assert.equal(result.status, "reviewed");
  assert.equal(result.snapshotId, snapshot);
  assert.ok(calls.some(call => call.sql === "COMMIT"));
  assert.ok(!calls.some(call => call.sql.includes("INSERT INTO opportunity_review_events")));
  assert.ok(!calls.some(call => call.sql.includes("UPDATE opportunities")));
});

test("rejects reuse of an idempotency key with a different payload", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, source_review_status")) return { rows: [{ id: "opp-1", source_review_status: "reviewed", source_review_reason: "source_changed" }] };
      if (sql.includes("WHERE request_id = $1")) return { rows: [{ opportunity_id: "opp-1", source_snapshot_id: null, reviewer: "curator", decision: "reviewed", notes: "Original notes" }] };
      return { rows: [] };
    },
    release() {}
  };
  await assert.rejects(() => decideSourceReview({ async connect() { return client; } }, {
    opportunityId: "opp-1", reviewer: "curator", decision: "reviewed",
    notes: "Changed notes", idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
  }), error => error.code === "IDEMPOTENCY_KEY_REUSED");
  assert.ok(calls.some(call => call.sql === "ROLLBACK"));
  assert.ok(!calls.some(call => call.sql.includes("INSERT INTO opportunity_review_events")));
});
