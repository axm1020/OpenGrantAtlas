import test from "node:test";
import assert from "node:assert/strict";
import { getSourceReviewSummary } from "../src/source-review-summary.js";

test("source review summary returns operational totals and grouped health signals", async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("total_opportunities")) {
        return { rows: [{
          total_opportunities: 12,
          pending_reviews: 4,
          reviewed: 5,
          dismissed: 1,
          stale_verifications: 3,
          blocked_sources: 1,
          unreachable_sources: 2,
          unsupported_sources: 1,
          due_reviews: 2,
          earliest_review_at: "2026-12-17T00:00:00.000Z",
          generated_at: "2026-12-17T12:00:00.000Z"
        }] };
      }
      if (sql.includes("source_review_reason")) return { rows: [{ reason: "source_changed", count: 3 }] };
      if (sql.includes("source_health_status")) return { rows: [{ status: "reachable", count: 8 }] };
      return { rows: [{ status: "stale", count: 3 }] };
    }
  };

  const result = await getSourceReviewSummary(pool);
  assert.equal(calls.length, 4);
  assert.equal(result.total_opportunities, 12);
  assert.equal(result.pending_reviews, 4);
  assert.equal(result.due_reviews, 2);
  assert.equal(result.pending_by_reason[0].reason, "source_changed");
  assert.equal(result.source_health[0].status, "reachable");
  assert.equal(result.verification[0].status, "stale");
});
