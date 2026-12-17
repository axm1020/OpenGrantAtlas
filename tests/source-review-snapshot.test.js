import test from "node:test";
import assert from "node:assert/strict";
import { getSourceReviewSnapshot } from "../src/source-review-snapshot.js";

const snapshotId = "123e4567-e89b-42d3-a456-426614174000";

test("loads a snapshot only when it belongs to the requested opportunity", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [{
        id: snapshotId,
        opportunity_id: "opportunity-1",
        content_hash: "a".repeat(64),
        source_url: "https://fund.example.org/call",
        captured_at: new Date("2026-12-17T00:00:00.000Z"),
        extraction_version: "http-check-v1",
        extracted_content: { bodyPreview: "Official programme content" }
      }] };
    }
  };
  const result = await getSourceReviewSnapshot(pool, "external-1", snapshotId);
  assert.equal(result.id, snapshotId);
  assert.equal(result.extracted_content.bodyPreview, "Official programme content");
  assert.deepEqual(calls[0].params, ["external-1", snapshotId]);
  assert.match(calls[0].sql, /snapshot\.opportunity_id = opportunity\.id/);
});

test("rejects malformed opportunity and snapshot identifiers before querying", async () => {
  let calls = 0;
  const pool = { async query() { calls += 1; throw new Error("query_must_not_run"); } };
  await assert.rejects(() => getSourceReviewSnapshot(pool, "", snapshotId), /opportunity ID/);
  await assert.rejects(() => getSourceReviewSnapshot(pool, "opportunity-1", "not-a-uuid"), /snapshot ID/);
  assert.equal(calls, 0);
});

test("returns a non-disclosing not-found result for missing or cross-opportunity snapshots", async () => {
  const pool = { async query() { return { rows: [] }; } };
  await assert.rejects(
    () => getSourceReviewSnapshot(pool, "opportunity-1", snapshotId),
    error => error.code === "SOURCE_SNAPSHOT_NOT_FOUND"
  );
});
