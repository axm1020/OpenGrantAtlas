import test from "node:test";
import assert from "node:assert/strict";
import { normalizeIatiActivity } from "../src/iati-interoperability.js";

const activity = {
  "@version": "2.03",
  "iati-identifier": "GB-GOV-1-ABC-123",
  "reporting-org": { "@ref": "GB-GOV-1", narrative: [{ text: "Example Development Agency" }] },
  title: { narrative: [{ text: "Rural water resilience programme" }] },
  description: { narrative: [{ text: "Support for water infrastructure and local delivery capacity." }] },
  "activity-status": { code: "2" },
  "activity-date": [
    { "@type": "1", "@iso-date": "2026-01-01" },
    { "@type": "3", "@iso-date": "2028-12-31" }
  ],
  "recipient-country": [{ "@code": "KE", "@percentage": "100" }],
  sector: [{ "@code": "140", "@vocabulary": "1", "@percentage": "100", narrative: [{ text: "Water supply and sanitation" }] }],
  transaction: [
    {
      "transaction-type": { code: "2" },
      "transaction-date": { "@iso-date": "2026-02-01" },
      value: { "@currency": "USD", "@value-date": "2026-02-01", text: "250000" },
      "provider-org": [{ ref: "GB-GOV-1", narrative: "Example Development Agency" }],
      "receiver-org": [{ ref: "KE-ORG-9", narrative: "County Water Authority" }]
    },
    {
      "transaction-type": { code: "3" },
      "transaction-date": { "@iso-date": "2026-03-01" },
      value: [{ "@currency": "USD", "@value-date": "2026-03-01", text: "75000" }]
    },
    {
      "transaction-type": { code: "99" },
      "transaction-date": { "@iso-date": "2026-03-02" },
      value: { "@currency": "USD", value: "5000" }
    },
    {
      "transaction-type": { code: "3" },
      "transaction-date": { "@iso-date": "2026-03-03" },
      value: { "@currency": "US" , value: "5000" }
    }
  ]
};

test("normalizes IATI activity identity, reporting organization, geography, sectors, and dates", () => {
  const result = normalizeIatiActivity(activity);
  assert.equal(result.activity.standard, "IATI");
  assert.equal(result.activity.identifier, "GB-GOV-1-ABC-123");
  assert.equal(result.activity.title, "Rural water resilience programme");
  assert.equal(result.activity.reportingOrganization.name, "Example Development Agency");
  assert.equal(result.activity.reportingOrganization.identifier, "GB-GOV-1");
  assert.equal(result.activity.startDate, "2026-01-01");
  assert.equal(result.activity.endDate, "2028-12-31");
  assert.deepEqual(result.activity.recipientCountries.map(x => x.code), ["KE"]);
  assert.equal(result.activity.sectors[0].code, "140");
  assert.match(result.provenance.contentHash, /^[a-f0-9]{64}$/);
});

test("keeps commitment and disbursement as distinct transaction stages", () => {
  const result = normalizeIatiActivity(activity);
  assert.deepEqual(result.activity.transactions.map(x => x.stage), ["commitment", "disbursement"]);
  assert.equal(result.activity.transactions[0].amount, 250000);
  assert.equal(result.activity.transactions[0].currency, "USD");
  assert.equal(result.activity.transactions[0].valueDate, "2026-02-01");
  assert.equal(result.activity.transactions[0].provider.identifier, "GB-GOV-1");
  assert.equal(result.activity.transactions[0].receiver.identifier, "KE-ORG-9");
});

test("rejects invalid records and excludes incomplete or unsupported transactions", () => {
  assert.throws(() => normalizeIatiActivity(null), /must be an object/);
  assert.throws(() => normalizeIatiActivity({}), /identifier is required/);
  const result = normalizeIatiActivity(activity);
  assert.equal(result.activity.transactions.length, 2);
  assert.ok(result.limitations.some(item => item.includes("Absence of a reported activity")));
  assert.ok(result.limitations.some(item => item.includes("not proof that a specific need is funded")));
});

test("produces deterministic provenance hashes and changes them when source data changes", () => {
  const first = normalizeIatiActivity(activity);
  const second = normalizeIatiActivity(structuredClone(activity));
  const changed = normalizeIatiActivity({ ...activity, title: { narrative: [{ text: "Updated activity title" }] } });
  assert.equal(first.provenance.contentHash, second.provenance.contentHash);
  assert.notEqual(first.provenance.contentHash, changed.provenance.contentHash);
});
