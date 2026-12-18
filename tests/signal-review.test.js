import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSignalValue,
  listOpportunitySignalReviewQueue,
  decideOpportunitySignal,
  listOpportunitySignalReviewHistory
} from "../src/signal-review.js";

test("normalizes dates, funding ranges, programme status, and eligibility without accepting ambiguous values", () => {
  assert.deepEqual(normalizeSignalValue("deadline_date", { date: "2027-06-30" }), { date: "2027-06-30" });
  assert.throws(() => normalizeSignalValue("deadline_date", { date: "2027-02-30" }), /ISO calendar date/);
  assert.deepEqual(normalizeSignalValue("funding_amount", {
    currency: "eur", minimum: 5000, maximum: 25000
  }), { currency: "EUR", minimum: 5000, maximum: 25000 });
  assert.throws(() => normalizeSignalValue("funding_amount", {
    currency: "EURO", minimum: 25000, maximum: 5000
  }), /ISO currency/);
  assert.throws(() => normalizeSignalValue("funding_amount", {
    currency: "ZZZ", minimum: 1000
  }), /ISO currency/);
  assert.throws(() => normalizeSignalValue("deadline_date", {
    date: "2027-06-30", unexpected: true
  }), /ISO calendar date/);
  assert.deepEqual(normalizeSignalValue("programme_status_signal", { status: "open" }), { status: "open" });
  assert.throws(() => normalizeSignalValue("programme_status_signal", { status: "maybe" }), /Unsupported programme status/);
  assert.deepEqual(normalizeSignalValue("applicant_eligibility_signal", {
    text: "Registered non-profit organizations may apply.",
    applicantTypes: ["NGO", "ngo", "University"],
    geographies: ["ke", "GLOBAL"]
  }), {
    text: "Registered non-profit organizations may apply.",
    applicantTypes: ["ngo", "university"],
    geographies: ["KE", "GLOBAL"]
  });
});

test("review queue uses bounded pagination and a validated field filter", async () => {
  let queryText;
  let queryParams;
  const pool = {
    async query(sql, params) {
      queryText = sql;
      queryParams = params;
      return { rows: Array.from({ length: 3 }, (_, i) => ({ id: `candidate-${i}` })) };
    }
  };
  const page = await listOpportunitySignalReviewQueue(pool, {
    field: "deadline_date", limit: 2, offset: 4
  });
  assert.deepEqual(queryParams, ["deadline_date", 3, 4]);
  assert.match(queryText, /candidate\.source_snapshot_id = \(/);
  assert.match(queryText, /opportunity\.source_health_status = 'reachable'/);
  assert.equal(page.data.length, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.offset, 4);
  await assert.rejects(() => listOpportunitySignalReviewQueue(pool, { field: "untrusted_sql" }), /Unsupported funding signal field/);
});

test("signal verification records an immutable review event and replaces the current field projection", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("FROM opportunity_signal_review_events") && sql.includes("idempotency_key")) return { rows: [] };
      if (sql.includes("FROM opportunity_signal_candidates candidate")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174001",
        opportunity_id: "123e4567-e89b-42d3-a456-426614174010",
        source_snapshot_id: "123e4567-e89b-42d3-a456-426614174020",
        field: "deadline_date",
        source_content_hash: "a".repeat(64),
        review_status: "pending",
        source_health_status: "reachable",
        source_url: "https://funder.example.org/call",
        captured_at: "2027-01-01T00:00:00.000Z"
      }] };
      if (sql.includes("FROM opportunity_snapshots")) return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174020" }] };
      if (sql.includes("INSERT INTO opportunity_signals")) return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174030" }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const result = await decideOpportunitySignal(pool, {
    candidateId: "123e4567-e89b-42d3-a456-426614174001",
    reviewer: "curator-1",
    decision: "verified",
    normalizedValue: { date: "2027-06-30" },
    note: "The official call page clearly states the closing date.",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174040"
  });
  assert.equal(result.decision, "verified");
  assert.equal(result.signalId, "123e4567-e89b-42d3-a456-426614174030");
  assert.equal(result.replayed, false);
  const eventIndex = calls.findIndex(call => call.sql.includes("INSERT INTO opportunity_signal_review_events"));
  const candidateUpdateIndex = calls.findIndex(call => call.sql.includes("UPDATE opportunity_signal_candidates"));
  const projectionInsertIndex = calls.findIndex(call => call.sql.includes("INSERT INTO opportunity_signals"));
  assert.ok(eventIndex >= 0 && candidateUpdateIndex > eventIndex && projectionInsertIndex > candidateUpdateIndex);
  assert.equal(calls[eventIndex].params[4], "verified");
  assert.equal(calls[eventIndex].params[5], JSON.stringify({ date: "2027-06-30" }));
  assert.ok(calls.some(call => call.sql.includes("pg_advisory_xact_lock")
    && call.params.includes("opportunity-source-refresh:123e4567-e89b-42d3-a456-426614174010")));
  assert.ok(calls.some(call => call.sql.includes("set_config('app.opportunity_signal_review_request_id'") && call.sql.includes("app.opportunity_signal_review_fingerprint")));
});

test("signal review rejects a candidate from a superseded source snapshot", async () => {
  let rolledBack = false;
  const client = {
    async query(sql) {
      if (sql.includes("FROM opportunity_signal_review_events") && sql.includes("idempotency_key")) return { rows: [] };
      if (sql.includes("FROM opportunity_signal_candidates candidate")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174001",
        opportunity_id: "123e4567-e89b-42d3-a456-426614174010",
        source_snapshot_id: "123e4567-e89b-42d3-a456-426614174020",
        field: "deadline_date",
        source_content_hash: "a".repeat(64),
        review_status: "pending",
        source_health_status: "reachable"
      }] };
      if (sql.includes("FROM opportunity_snapshots")) return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174099" }] };
      if (sql === "ROLLBACK") rolledBack = true;
      return { rows: [] };
    },
    release() {}
  };
  await assert.rejects(() => decideOpportunitySignal({ async connect() { return client; } }, {
    candidateId: "123e4567-e89b-42d3-a456-426614174001",
    reviewer: "curator-1",
    decision: "verified",
    normalizedValue: { date: "2027-06-30" },
    note: "Reviewed official source.",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174041"
  }), error => error.code === "OPPORTUNITY_SIGNAL_CANDIDATE_SUPERSEDED");
  assert.equal(rolledBack, true);
});

test("signal review history is immutable, bounded, and tied to original source provenance", async () => {
  let queryText;
  let queryParams;
  const pool = {
    async query(sql, params) {
      queryText = sql;
      queryParams = params;
      return { rows: [{ id: "event-1" }, { id: "event-2" }, { id: "event-3" }] };
    }
  };
  const history = await listOpportunitySignalReviewHistory(pool,
    "123e4567-e89b-42d3-a456-426614174001", { limit: 2, offset: 5 });
  assert.deepEqual(queryParams, ["123e4567-e89b-42d3-a456-426614174001", 3, 5]);
  assert.match(queryText, /opportunity_signal_review_events event/);
  assert.match(queryText, /JOIN opportunity_snapshots snapshot/);
  assert.match(queryText, /ORDER BY event.created_at DESC, event.id DESC/);
  assert.equal(history.data.length, 2);
  assert.equal(history.hasMore, true);
  assert.equal(history.offset, 5);
  await assert.rejects(
    () => listOpportunitySignalReviewHistory(pool, "not-a-uuid"),
    /valid signal candidate UUID/
  );
});
