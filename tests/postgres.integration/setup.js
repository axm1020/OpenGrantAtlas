import assert from "node:assert/strict";
import { Pool } from "pg";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { PostgresStore } from "../../src/postgres-store.js";
import { importCatalogue } from "../../src/import-catalogue.js";
import { verifyDueSources } from "../../src/verify-sources.js";
import { countSourceReviewQueue, decideSourceReview, listSourceReviewQueue } from "../../src/review-queue.js";
import { listSourceReviewHistory } from "../../src/source-review-history.js";
import { getSourceReviewSummary } from "../../src/source-review-summary.js";
import { getSourceReviewSnapshot } from "../../src/source-review-snapshot.js";
import { validateNeedSubmission } from "../../src/need-intelligence.js";
import { listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview } from "../../src/partner-review.js";
import { listNeedEvidenceReviewQueue, decideNeedEvidence } from "../../src/need-evidence-review.js";
import { decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory } from "../../src/signal-review.js";
import { before, after } from "node:test";
export { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory };
export const databaseUrl = process.env.DATABASE_URL_TEST;
export const enabled = Boolean(databaseUrl);
export let admin;
export let runtime;
export let monitorPool;
export let reviewerPool;
export let store;
export const orgOne = "123e4567-e89b-42d3-a456-426614174000";
export const orgTwo = "123e4567-e89b-42d3-a456-426614174001";
export const orgThree = "123e4567-e89b-42d3-a456-426614174002";
export const orgFour = "123e4567-e89b-42d3-a456-426614174003";
export const orgFive = "123e4567-e89b-42d3-a456-426614174004";
export const orgSix = "123e4567-e89b-42d3-a456-426614174005";
export const orgSeven = "123e4567-e89b-42d3-a456-426614174006";

export async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

before(async () => {
  if (!enabled) return;
  const migrated = spawnSync(process.execPath, ["src/migrate.js"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: "utf8"
  });
  assert.equal(migrated.status, 0, `migration failed: ${migrated.stderr || migrated.stdout}`);

  admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const seed = JSON.parse(await readFile("data/opportunities.json", "utf8"));
  const imported = await importCatalogue(admin, seed);
  assert.equal(imported.imported, seed.length);

  await admin.query("CREATE ROLE opengrant_app LOGIN PASSWORD 'integration-only-secret'");
  const bootstrap = await readFile("db/bootstrap/runtime-role.sql", "utf8");
  await admin.query(bootstrap);
  await admin.query("GRANT opengrant_runtime TO opengrant_app");
  await admin.query("CREATE ROLE opengrant_monitor LOGIN PASSWORD 'monitor-only-secret'");
  const maintenanceRole = await readFile("db/bootstrap/maintenance-role.sql", "utf8");
  await admin.query(maintenanceRole);
  await admin.query("GRANT opengrant_maintenance TO opengrant_monitor");
  await admin.query("CREATE ROLE opengrant_curator LOGIN PASSWORD 'curator-only-secret'");
  const reviewerRole = await readFile("db/bootstrap/reviewer-role.sql", "utf8");
  await admin.query(reviewerRole);
  await admin.query("GRANT opengrant_reviewer TO opengrant_curator");

  await admin.query(
    "INSERT INTO organizations (id, name, slug) VALUES ($1,'Tenant One','tenant-one'),($2,'Tenant Two','tenant-two'),($3,'Tenant Three','tenant-three'),($4,'Tenant Four','tenant-four'),($5,'Tenant Five','tenant-five'),($6,'Tenant Six','tenant-six'),($7,'Tenant Seven','tenant-seven')",
    [orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven]
  );
  await admin.query(
    "INSERT INTO organization_memberships (organization_id, principal_id, role) VALUES ($1,'user-one','owner'),($2,'user-two','editor'),($2,'user-two-admin','admin'),($3,'user-three','owner'),($4,'user-four','owner'),($5,'user-five','owner'),($6,'user-six','owner'),($7,'user-seven','owner')",
    [orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven]
  );

  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = "opengrant_app";
  runtimeUrl.password = "integration-only-secret";
  runtime = new Pool({ connectionString: runtimeUrl.toString(), max: 1 });
  const monitorUrl = new URL(databaseUrl);
  monitorUrl.username = "opengrant_monitor";
  monitorUrl.password = "monitor-only-secret";
  monitorPool = new Pool({ connectionString: monitorUrl.toString(), max: 1 });
  const reviewerUrl = new URL(databaseUrl);
  reviewerUrl.username = "opengrant_curator";
  reviewerUrl.password = "curator-only-secret";
  reviewerPool = new Pool({ connectionString: reviewerUrl.toString(), max: 1 });
  store = new PostgresStore(runtime);
});

after(async () => {
  await runtime?.end();
  await monitorPool?.end();
  await reviewerPool?.end();
  await admin?.end();
});



export async function createVerifiedNeed(principalId, organizationId, suffix, base) {
  const submission = validateNeedSubmission({
    title: `Verified need ${suffix} for resilient water access`,
    problemStatement: `Communities require a documented and independently verified water resilience intervention for ${suffix}.`,
    category: "water",
    geographies: ["KE"],
    requestedCapabilities: ["water treatment", "community delivery"],
    urgency: 4,
    beneficiaryEstimate: 1200,
    budget: null,
    sharingScope: "private",
    evidence: [{
      sourceUrl: `https://evidence.example.org/need-${suffix.toLowerCase()}`,
      contentHash: createHash("sha256").update(`candidate-source-${suffix}`).digest("hex"),
      sourceType: "official"
    }]
  });
  assert.equal(submission.ok, true);
  const created = await store.createUnfundedNeed(
    principalId, organizationId, submission.value,
    `123e4567-e89b-42d3-a456-4266141746${base}`
  );
  await decideNeedEvidence(reviewerPool, {
    evidenceId: created.evidence[0].id,
    reviewer: "curator-one",
    decision: "verified",
    note: "Official originating evidence independently checked for this integration scenario.",
    idempotencyKey: `123e4567-e89b-42d3-a456-4266141747${base}`
  });
  return created;
}
