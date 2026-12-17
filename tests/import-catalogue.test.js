import test from "node:test";
import assert from "node:assert/strict";
import { prepareCatalogueRecord } from "../src/import-catalogue.js";

const record = {
  id: "sample-grant",
  name: "Sample Grant",
  funder: "Example Foundation",
  sourceUrl: "https://funding.example.org/programme",
  applicationUrl: "http://insecure.example.org/apply",
  status: "verify_before_apply",
  themes: ["privacy", "open-source"],
  applicantTypes: ["company"],
  minGrantEur: 1000,
  maxGrantEur: 5000,
  deadline: "2027-03-01T12:00:00Z",
  geography: "Check country-specific rules",
  requirements: ["Publish funded outputs under an open licence"],
  sourceNote: "Recheck the official call.",
  lastChecked: "2026-12-17"
};

test("prepares catalogue records without inventing verification", () => {
  const prepared = prepareCatalogueRecord(record);
  assert.equal(prepared.status, "unverified");
  assert.equal(prepared.verificationStatus, "unverified");
  assert.equal(prepared.sourceStatusLabel, "verify_before_apply");
  assert.equal(prepared.applicationUrl, null);
  assert.equal(prepared.currency, "EUR");
  assert.equal(prepared.fingerprint.length, 64);
  assert.equal(prepared.sourceLastChecked, "2026-12-17");
  assert.deepEqual(prepared.eligibilityRules.requirements, record.requirements);
});

test("rejects malformed deadlines and invalid grant ranges", () => {
  assert.throws(() => prepareCatalogueRecord({ ...record, deadline: "not-a-date" }), /invalid_deadline/);
  assert.throws(() => prepareCatalogueRecord({ ...record, minGrantEur: 9000, maxGrantEur: 1000 }), /grant_amount_range_invalid/);
});

test("does not accept an invalid official source", () => {
  assert.throws(() => prepareCatalogueRecord({ ...record, sourceUrl: "http://example.org" }), /invalid_opportunity/);
});
