import test from "node:test";
import assert from "node:assert/strict";
import { listSourceReviewHistory } from "../src/source-review-history.js";

function fakePool({ opportunity = { id: "uuid-1" }, events = [], count = events.length } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id FROM opportunities")) return { rows: opportunity ? [opportunity] : [] };
      if (sql.includes("count(*)")) return { rows: [{ count }] };
      return { rows: events };
    }
  };
}

test("source review history returns immutable event and source snapshot provenance with bounded pagination", async () => {
  const pool = fakePool({
    events: [{ id: "event-1", decision: "reviewed", reviewer: "curator-1",
      source_snapshot_id: "snapshot-1", snapshot_source_url: "https://example.org/grants",
      snapshot_content_hash: "a".repeat(64), snapshot_captured_at: new Date("2026-12-01T00:00:00Z") }],
    count: 3
  });
  const result = await listSourceReviewHistory(pool, "external-1", { limit: 500, offset: -4 });
  assert.equal(result.limit, 100);
  assert.equal(result.offset, 0);
  assert.equal(result.count, 3);
  assert.equal(result.hasMore, true);
  assert.equal(result.data[0].snapshot_content_hash, "a".repeat(64));
  assert.deepEqual(pool.calls[2].params, ["uuid-1", 100, 0]);
});

test("source review history rejects unknown opportunities", async () => {
  const pool = fakePool({ opportunity: null });
  await assert.rejects(
    () => listSourceReviewHistory(pool, "missing"),
    error => error.code === "OPPORTUNITY_NOT_FOUND"
  );
});

test("source review history validates identifiers before querying", async () => {
  const pool = fakePool();
  await assert.rejects(() => listSourceReviewHistory(pool, " "));
  assert.equal(pool.calls.length, 0);
});
