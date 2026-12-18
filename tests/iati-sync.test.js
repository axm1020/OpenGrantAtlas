import test from "node:test";
import assert from "node:assert/strict";
import { fetchIatiPage, ingestIatiActivities } from "../src/iati-sync.js";

const sample = {
  "iati-identifier": "AA-123456",
  title: [{ narrative: [{ text: "Community water resilience" }] }],
  "reporting-org": [{ ref: "AA-GOV", narrative: [{ text: "Agency A" }] }],
  transaction: [{ "transaction-type": { code: "3" }, "transaction-date": "2026-01-10",
    value: { value: "1200", "@currency": "USD" }, description: "Reported disbursement" }]
};

test("IATI page client pins the official endpoint, key header, and bounded pagination", async () => {
  let requested;
  const result = await fetchIatiPage({ apiKey: "test-subscription-key", start: 25, rows: 50,
    fetchImpl: async (url, options) => {
      requested = { url: String(url), options };
      return { ok: true, json: async () => ({ response: { docs: [{ iati_json: sample }], numFound: 100 } }) };
    } });
  assert.equal(result.docs.length, 1);
  assert.match(requested.url, /^https:\/\/api\.iatistandard\.org\/datastore\/activity\/select\?/);
  assert.equal(new URL(requested.url).searchParams.get("start"), "25");
  assert.equal(requested.options.headers["Ocp-Apim-Subscription-Key"], "test-subscription-key");
  assert.equal(requested.options.redirect, "error");
  await assert.rejects(() => fetchIatiPage({ apiKey: "bad", fetchImpl: async () => { throw new Error("unexpected"); } }), /IATI_API_SUBSCRIPTION_KEY/);
});

test("IATI ingestion preserves normalized publisher-reported snapshots and is idempotent", async () => {
  const inserted = new Set();
  const rows = [];
  const pool = { connect: async () => ({ query: async (sql, values) => {
    if (!sql.includes("INSERT INTO iati_activity_snapshots")) throw new Error("unexpected_query");
    rows.push(values);
    const key = values[0] + ":" + values[1];
    if (inserted.has(key)) return { rowCount: 0, rows: [] };
    inserted.add(key);
    return { rowCount: 1, rows: [{ id: "snapshot-id" }] };
  }, release() {} }) };
  const fetchPage = async () => ({ docs: [{ iati_json: sample }, { iati_json: sample }], total: 2 });
  const first = await ingestIatiActivities(pool, { apiKey: "test-subscription-key", pageSize: 10, maxPages: 1, fetchPage });
  const second = await ingestIatiActivities(pool, { apiKey: "test-subscription-key", pageSize: 10, maxPages: 1, fetchPage });
  assert.deepEqual([first.fetched, first.inserted, first.unchanged, first.rejected], [2, 1, 1, 0]);
  assert.deepEqual([second.inserted, second.unchanged], [0, 2]);
  assert.equal(JSON.parse(rows[0][4]).transactions[0].stage, "disbursement");
  assert.equal(JSON.parse(rows[0][5]).sourceRecordStatus, "publisher_reported");
});
