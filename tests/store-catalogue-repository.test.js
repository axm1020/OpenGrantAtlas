import test from "node:test";
import assert from "node:assert/strict";
import { PostgresStore } from "../src/postgres-store.js";

function opportunityRow(overrides = {}) {
  return {
    id: "db-1",
    external_id: "official-1",
    name: "Community Water Systems",
    funder_name: "Regional Funder",
    summary: "Improve access to clean water",
    source_url: "https://example.org/programme",
    application_url: null,
    status: "open",
    source_status_label: null,
    verification_status: "verified",
    last_verified_at: "2026-01-01T00:00:00.000Z",
    next_review_at: null,
    deadline_at: "2027-01-01T00:00:00.000Z",
    currency: "EUR",
    amount_min: "1000",
    amount_max: "5000",
    themes: ["water"],
    applicant_types: ["nonprofit"],
    eligibility_rules: { geography: "Türkiye", requirements: ["registration"] },
    source_note: "Official programme page",
    source_last_checked: null,
    source_health_status: "reachable",
    last_source_check_at: null,
    last_source_http_status: 200,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-02-01T00:00:00.000Z",
    ...overrides
  };
}

test("catalogue repository preserves the public opportunity mapping and filters", async () => {
  const calls = [];
  const pool = {
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("SELECT count(*)")) return { rows: [{ count: 1 }] };
      return { rows: [opportunityRow()] };
    }
  };
  const store = new PostgresStore(pool);
  const result = await store.listOpportunities({
    query: "water",
    verification: "verified",
    deadlineFrom: "2026-01-01",
    deadlineTo: "2027-01-01",
    sort: "name_asc",
    limit: 10,
    offset: 0
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].values[0], "%water%");
  assert.equal(calls[0].values[2], "verified");
  assert.match(calls[0].sql, /ORDER BY lower\(opportunity\.name\) ASC/);
  assert.deepEqual(result, {
    data: [{
      id: "official-1",
      name: "Community Water Systems",
      summary: "Improve access to clean water",
      funder: "Regional Funder",
      themes: ["water"],
      minGrantEur: 1000,
      maxGrantEur: 5000,
      deadline: "2027-01-01T00:00:00.000Z",
      status: "open",
      verificationStatus: "verified",
      lastVerifiedAt: "2026-01-01T00:00:00.000Z",
      applicantTypes: ["nonprofit"],
      geography: "Türkiye",
      requirements: ["registration"],
      sourceUrl: "https://example.org/programme",
      applicationUrl: null,
      sourceNote: "Official programme page",
      lastChecked: null,
      sourceHealthStatus: "reachable",
      lastSourceCheckAt: null,
      lastSourceHttpStatus: 200,
      updatedAt: "2026-02-01T00:00:00.000Z"
    }],
    count: 1,
    limit: 10,
    offset: 0,
    hasMore: false,
    sort: "name_asc"
  });
});

test("catalogue repository rejects inverted deadline ranges", async () => {
  const store = new PostgresStore({ connect: async () => ({ query: async () => ({ rows: [] }), release() {} }), query: async () => ({ rows: [] }) });
  await assert.rejects(
    store.listOpportunities({ deadlineFrom: "2027-02-01", deadlineTo: "2027-01-01" }),
    /deadlineFrom must not be after deadlineTo/
  );
});

test("catalogue repository keeps the 5,000-record matching safety cap", async () => {
  const rows = Array.from({ length: 5001 }, (_, index) => opportunityRow({ id: String(index) }));
  const store = new PostgresStore({ connect: async () => ({ query: async () => ({ rows: [] }), release() {} }), query: async () => ({ rows }) });
  await assert.rejects(
    store.listAllOpportunities(),
    error => error.code === "CATALOGUE_CAPACITY_EXCEEDED"
  );
});

test("catalogue repository supports lookup by internal or external opportunity ID", async () => {
  let query;
  const store = new PostgresStore({
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
    async query(sql, values) {
      query = { sql, values };
      return { rows: [opportunityRow()] };
    }
  });
  const result = await store.getOpportunity("official-1");
  assert.equal(query.values[0], "official-1");
  assert.match(query.sql, /external_id = \$1/);
  assert.equal(result.id, "official-1");
});
