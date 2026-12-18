import test from "node:test";
import assert from "node:assert/strict";
import {
  partnerProfileFingerprint,
  decidePartnerProfileReview,
  listPartnerProfileReviewQueue
} from "../src/partner-review.js";

const org = "123e4567-e89b-42d3-a456-426614174000";
const profile = {
  public_name: "Water Systems",
  legal_name: "Water Systems Ltd",
  website_url: "https://water.example.org",
  sectors: ["water", "health"],
  geographies: ["KE"],
  capabilities: ["water treatment"],
  network_visibility: "discoverable",
  evidence: [{ sourceUrl: "https://water.example.org/evidence", contentHash: "a".repeat(64), sourceType: "official" }]
};

test("partner profile fingerprints are deterministic across object key ordering", () => {
  const reordered = Object.fromEntries(Object.entries(profile).reverse());
  assert.equal(partnerProfileFingerprint(profile), partnerProfileFingerprint(reordered));
  assert.match(partnerProfileFingerprint(profile), /^[a-f0-9]{64}$/);
});

test("partner review decisions fail closed on invalid reviewer, snapshot, and decision input", async () => {
  await assert.rejects(() => decidePartnerProfileReview(null, {
    organizationId: org, reviewer: "", decision: "verified", note: "Reviewed evidence.",
    expectedProfileFingerprint: "a".repeat(64), idempotencyKey: org
  }), /verified reviewer subject/);
  await assert.rejects(() => decidePartnerProfileReview(null, {
    organizationId: org, reviewer: "curator-1", decision: "approved", note: "Reviewed evidence.",
    expectedProfileFingerprint: "a".repeat(64), idempotencyKey: org
  }), /decision/);
  await assert.rejects(() => decidePartnerProfileReview(null, {
    organizationId: org, reviewer: "curator-1", decision: "verified", note: "Reviewed evidence.",
    expectedProfileFingerprint: "invalid", idempotencyKey: org
  }), /fingerprint/);
});

test("partner review queue enforces bounded pagination and reviewer pool access", async () => {
  const calls = [];
  const pool = { async query(sql, values) {
    calls.push({ sql, values });
    return { rows: [profile] };
  }};
  const page = await listPartnerProfileReviewQueue(pool, { limit: 500, offset: -2 });
  assert.equal(page.limit, 100);
  assert.equal(page.offset, 0);
  assert.equal(page.data.length, 1);
  assert.match(calls[0].sql, /verification_status = 'pending_review'/);
  assert.deepEqual(calls[0].values, [100, 0]);
});
