import test from "node:test";
import assert from "node:assert/strict";
import {
  buildIatiDatastoreUrl,
  extractIatiActivities,
  fetchIatiDatastorePage
} from "../src/iati-datastore-client.js";
import { runIatiSyncOnce } from "../src/iati-scheduler.js";

const sample = {
  "iati-identifier": "GB-GOV-1-ACTIVITY-1",
  title: { narrative: [{ text: "Community water access" }] }
};

test("builds a fixed-host IATI Datastore v3 structured activity query", () => {
  const url = buildIatiDatastoreUrl({ query: "recipient_country_code:KE", start: 250, rows: 1000 });
  assert.equal(url.origin, "https://api.iatistandard.org");
  assert.equal(url.pathname, "/datastore/activity/select");
  assert.equal(url.searchParams.get("collection"), "activity");
  assert.equal(url.searchParams.get("responsetype"), "iati_json");
  assert.equal(url.searchParams.get("q"), "recipient_country_code:KE");
  assert.equal(url.searchParams.get("start"), "250");
  assert.equal(url.searchParams.get("rows"), "1000");
  assert.throws(() => buildIatiDatastoreUrl({ query: "" }), /query is required/);
  assert.throws(() => buildIatiDatastoreUrl({ query: "*:*", rows: 1001 }), /page size/);
});

test("extracts IATI activity arrays and singleton structured payloads", () => {
  assert.deepEqual(extractIatiActivities({ "iati-activities": { "iati-activity": [sample] } }), [sample]);
  assert.deepEqual(extractIatiActivities({ "iati-activity": sample }), [sample]);
  assert.deepEqual(extractIatiActivities([sample]), [sample]);
  assert.throws(() => extractIatiActivities({ response: { docs: [{}] } }), /flat Solr documents/);
});

test("fetches structured activity JSON with the subscription key in the required header", async () => {
  let captured;
  const result = await fetchIatiDatastorePage({
    apiKey: "test-subscription-key",
    query: "recipient_country_code:KE",
    rows: 50,
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return new Response(JSON.stringify({
        "iati-activities": { "iati-activity": [sample] },
        total: 1
      }), { status: 200, headers: { "content-type": "application/json", etag: '"activity-etag"' } });
    }
  });
  assert.equal(captured.options.headers["Ocp-Apim-Subscription-Key"], "test-subscription-key");
  assert.equal(captured.url.includes("test-subscription-key"), false);
  assert.equal(result.activities.length, 1);
  assert.equal(result.total, 1);
  assert.equal(result.statusCode, 200);
  assert.equal(result.responseHeaders.etag, '"activity-etag"');
});

test("retries rate-limited requests within a bounded retry budget", async () => {
  let calls = 0;
  const result = await fetchIatiDatastorePage({
    apiKey: "test-subscription-key",
    query: "recipient_country_code:KE",
    maxRetries: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return new Response(JSON.stringify({ "iati-activities": { "iati-activity": [sample] }, total: 1 }), { status: 200 });
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.activities[0]["iati-identifier"], sample["iati-identifier"]);
});

test("fails closed on missing keys and invalid or flat responses", async () => {
  await assert.rejects(() => fetchIatiDatastorePage({ apiKey: "", query: "*:*" }), /API key is required/);
  await assert.rejects(() => fetchIatiDatastorePage({
    apiKey: "test-subscription-key", query: "*:*",
    fetchImpl: async () => new Response(JSON.stringify({ response: { docs: [{}] } }), { status: 200 })
  }), /flat Solr documents/);
  await assert.rejects(() => runIatiSyncOnce({ client: { query: async () => ({ rows: [] }) }, apiKey: "" }), /IATI_DATASTORE_API_KEY/);
});

test("validates the fingerprint pepper before claiming a source", async () => {
  const originalPepper = process.env.IATI_FINGERPRINT_PEPPER;
  let claims = 0;
  const client = { query: async () => { claims += 1; return { rows: [] }; } };
  try {
    delete process.env.IATI_FINGERPRINT_PEPPER;
    await assert.rejects(
      () => runIatiSyncOnce({ client, apiKey: "test-subscription-key" }),
      /IATI_FINGERPRINT_PEPPER_required/
    );
    assert.equal(claims, 0);

    process.env.IATI_FINGERPRINT_PEPPER = "too-short";
    await assert.rejects(
      () => runIatiSyncOnce({ client, apiKey: "test-subscription-key" }),
      /IATI_FINGERPRINT_PEPPER_MUST_BE_AT_LEAST_32_BYTES/
    );
    assert.equal(claims, 0);
  } finally {
    if (originalPepper === undefined) delete process.env.IATI_FINGERPRINT_PEPPER;
    else process.env.IATI_FINGERPRINT_PEPPER = originalPepper;
  }
});
