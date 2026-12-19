import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { PostgresStore } from "../src/postgres-store.js";
import { importCatalogue } from "../src/import-catalogue.js";
import { verifyDueSources } from "../src/verify-sources.js";
import { countSourceReviewQueue, decideSourceReview, listSourceReviewQueue } from "../src/review-queue.js";
import { listSourceReviewHistory } from "../src/source-review-history.js";
import { getSourceReviewSummary } from "../src/source-review-summary.js";
import { getSourceReviewSnapshot } from "../src/source-review-snapshot.js";
import { validateNeedSubmission } from "../src/need-intelligence.js";
import { listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview } from "../src/partner-review.js";
import { listNeedEvidenceReviewQueue, decideNeedEvidence } from "../src/need-evidence-review.js";
import { decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory } from "../src/signal-review.js";

const databaseUrl = process.env.DATABASE_URL_TEST;
const enabled = Boolean(databaseUrl);
let admin;
let runtime;
let monitorPool;
let reviewerPool;
let store;
const orgOne = "123e4567-e89b-42d3-a456-426614174000";
const orgTwo = "123e4567-e89b-42d3-a456-426614174001";
const orgThree = "123e4567-e89b-42d3-a456-426614174002";
const orgFour = "123e4567-e89b-42d3-a456-426614174003";
const orgFive = "123e4567-e89b-42d3-a456-426614174004";
const orgSix = "123e4567-e89b-42d3-a456-426614174005";
const orgSeven = "123e4567-e89b-42d3-a456-426614174006";

async function freePort() {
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

test("every organization-owned table has enabled and forced row-level security", { skip: !enabled }, async () => {
  const result = await runtime.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND EXISTS (
         SELECT 1 FROM information_schema.columns column_info
          WHERE column_info.table_schema = n.nspname
            AND column_info.table_name = c.relname
            AND column_info.column_name = 'organization_id'
       )
     ORDER BY c.relname
  `);
  assert.ok(result.rows.length >= 4, "expected tenant-owned tables to be discovered from the schema");
  for (const table of result.rows) {
    assert.equal(table.relrowsecurity, true, `${table.relname} must enable RLS`);
    assert.equal(table.relforcerowsecurity, true, `${table.relname} must force RLS`);
  }
});

test("unfunded need intake is tenant-isolated, idempotent, audited, and cannot self-verify evidence", { skip: !enabled }, async () => {
  const input = validateNeedSubmission({
    title: "Rural clean water access",
    problemStatement: "Rural clinics need reliable clean water treatment systems to protect patients and improve infection prevention.",
    category: "health",
    geographies: ["KE"],
    requestedCapabilities: ["water treatment", "rural health"],
    urgency: 5,
    beneficiaryEstimate: null,
    budget: null,
    sharingScope: "private",
    evidence: [{
      sourceUrl: "https://evidence.example.org/clinic-water-needs",
      contentHash: createHash("sha256").update("verified-source-snapshot").digest("hex"),
      sourceType: "official",
      reviewStatus: "verified"
    }]
  });
  assert.equal(input.ok, true);
  assert.equal(input.value.evidence[0].reviewStatus, "pending");
  const key = "123e4567-e89b-42d3-a456-426614174099";
  const created = await store.createUnfundedNeed("user-one", orgOne, input.value, key, "req-need-create");
  assert.equal(created.status, "submitted");
  assert.equal(created.sharing_scope, "private");
  await assert.rejects(
    () => runtime.query("UPDATE unfunded_needs SET sharing_scope = 'public' WHERE id = $1", [created.id]),
    /permission denied/
  );
  const consentInput = {
    sharingScope: "public",
    purpose: "Publish this verified need so eligible funders and delivery partners can discover it.",
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    audienceOrganizationIds: []
  };
  const consentKey = "123e4567-e89b-42d3-a456-426614174095";
  const grantedConsent = await store.grantNeedSharingConsent("user-one", orgOne, created.id, consentInput, consentKey, "123e4567-e89b-42d3-a456-426614174091");
  assert.equal(grantedConsent.action, "granted");
  assert.equal(grantedConsent.sharing_scope, "public");
  assert.equal(grantedConsent.replayed, false);
  const consentReplay = await store.grantNeedSharingConsent("user-one", orgOne, created.id, consentInput, consentKey, "req-consent-replay");
  assert.equal(consentReplay.id, grantedConsent.id);
  assert.equal(consentReplay.replayed, true);
  const activeConsent = await store.listNeedSharingConsents("user-one", orgOne, created.id);
  assert.equal(activeConsent.find(item => item.sharing_scope === "public").active, true);
  await assert.rejects(
    () => store.grantNeedSharingConsent("user-two", orgTwo, created.id, consentInput, "123e4567-e89b-42d3-a456-426614174094"),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  const revokedConsent = await store.revokeNeedSharingConsent(
    "user-one", orgOne, created.id, "public", "123e4567-e89b-42d3-a456-426614174093", "123e4567-e89b-42d3-a456-426614174090"
  );
  assert.equal(revokedConsent.action, "revoked");
  const revokedReplay = await store.revokeNeedSharingConsent(
    "user-one", orgOne, created.id, "public", "123e4567-e89b-42d3-a456-426614174093", "123e4567-e89b-42d3-a456-426614174089"
  );
  assert.equal(revokedReplay.replayed, true);
  const revokedState = await store.listNeedSharingConsents("user-one", orgOne, created.id);
  assert.equal(revokedState.find(item => item.sharing_scope === "public").active, false);
  assert.equal(revokedState.find(item => item.sharing_scope === "public").action, "revoked");
  const consortiumInput = {
    sharingScope: "consortium",
    purpose: "Share this need only with the named delivery consortium organizations.",
    expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
    audienceOrganizationIds: [orgTwo]
  };
  await assert.rejects(
    () => store.grantNeedSharingConsent("user-one", orgOne, created.id, {
      ...consortiumInput, audienceOrganizationIds: [orgTwo, orgTwo]
    }, "123e4567-e89b-42d3-a456-426614174088"),
    /unique and cannot include/
  );
  const consortiumGrant = await store.grantNeedSharingConsent(
    "user-one", orgOne, created.id, consortiumInput, "123e4567-e89b-42d3-a456-426614174087"
  );
  assert.equal(consortiumGrant.sharing_scope, "consortium");
  assert.deepEqual(consortiumGrant.audience_organization_ids, [orgTwo]);
  const consentProjectionGranted = await admin.query(
    "SELECT action, consent_event_id FROM need_sharing_consent_current WHERE source_organization_id = $1 AND need_id = $2",
    [orgOne, created.id]
  );
  assert.equal(consentProjectionGranted.rows[0].action, "granted");
  assert.equal(consentProjectionGranted.rows[0].consent_event_id, consortiumGrant.id);
  const invitationKey = "123e4567-e89b-42d3-a456-426614174085";
  const invitation = await store.inviteNeedConsortiumPartner(
    "user-one", orgOne, created.id, consortiumGrant.id, orgTwo, invitationKey, "123e4567-e89b-42d3-a456-426614174084"
  );
  assert.equal(invitation.action, "invited");
  const invitationReplay = await store.inviteNeedConsortiumPartner(
    "user-one", orgOne, created.id, consortiumGrant.id, orgTwo, invitationKey
  );
  assert.equal(invitationReplay.invitation_id, invitation.invitation_id);
  assert.equal(invitationReplay.replayed, true);
  await assert.rejects(
    () => store.inviteNeedConsortiumPartner(
      "user-one", orgOne, created.id, consortiumGrant.id, orgTwo, "123e4567-e89b-42d3-a456-426614174083"
    ),
    error => error.code === "NEED_CONSORTIUM_INVITATION_ALREADY_ACTIVE"
  );
  const incomingInvitations = await store.listIncomingNeedConsortiumInvitations("user-two-admin", orgTwo);
  assert.equal(incomingInvitations.find(item => item.invitation_id === invitation.invitation_id).pending, true);
  await assert.rejects(
    () => store.respondToNeedConsortiumInvitation(
      "user-two", orgTwo, invitation.invitation_id, "accepted", "123e4567-e89b-42d3-a456-426614174082"
    ),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  const acceptedInvitation = await store.respondToNeedConsortiumInvitation(
    "user-two-admin", orgTwo, invitation.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174081", "123e4567-e89b-42d3-a456-426614174080"
  );
  assert.equal(acceptedInvitation.action, "accepted");
  const acceptedReplay = await store.respondToNeedConsortiumInvitation(
    "user-two-admin", orgTwo, invitation.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174081"
  );
  assert.equal(acceptedReplay.replayed, true);
  const outgoingInvitations = await store.listNeedConsortiumInvitations("user-one", orgOne, created.id);
  assert.equal(outgoingInvitations.find(item => item.invitation_id === invitation.invitation_id).access_granted, true);
  const revokedInvitation = await store.revokeNeedConsortiumInvitation(
    "user-one", orgOne, created.id, invitation.invitation_id, "123e4567-e89b-42d3-a456-426614174079"
  );
  assert.equal(revokedInvitation.action, "revoked");
  await assert.rejects(
    () => runtime.query("UPDATE need_consortium_invitation_events SET action = 'accepted'"),
    /permission denied/
  );
  const revokedInvitations = await store.listNeedConsortiumInvitations("user-one", orgOne, created.id);
  assert.equal(revokedInvitations.find(item => item.invitation_id === invitation.invitation_id).access_granted, false);
  const consortiumRevoke = await store.revokeNeedSharingConsent(
    "user-one", orgOne, created.id, "consortium", "123e4567-e89b-42d3-a456-426614174078"
  );
  assert.equal(consortiumRevoke.action, "revoked");
  const consentProjectionRevoked = await admin.query(
    "SELECT action FROM need_sharing_consent_current WHERE source_organization_id = $1 AND need_id = $2",
    [orgOne, created.id]
  );
  assert.equal(consentProjectionRevoked.rows[0].action, "revoked");
  await assert.rejects(
    () => runtime.query("UPDATE need_sharing_consent_events SET action = 'granted'"),
    /permission denied/
  );
  await assert.rejects(
    () => store.revokeNeedSharingConsent("user-one", orgOne, created.id, "public", "123e4567-e89b-42d3-a456-426614174092"),
    error => error.code === "NEED_SHARING_CONSENT_NOT_ACTIVE"
  );
  assert.equal(created.evidence.length, 1);
  assert.equal(created.evidence[0].review_status, "pending");
  const replay = await store.createUnfundedNeed("user-one", orgOne, input.value, key, "req-need-replay");
  assert.equal(replay.id, created.id);
  assert.equal(replay.replayed, true);
  const concurrentKey = "123e4567-e89b-42d3-a456-426614174098";
  const concurrent = await Promise.all([
    store.createUnfundedNeed("user-one", orgOne, input.value, concurrentKey, "req-need-concurrent-a"),
    store.createUnfundedNeed("user-one", orgOne, input.value, concurrentKey, "req-need-concurrent-b")
  ]);
  assert.equal(concurrent[0].id, concurrent[1].id);
  await assert.rejects(
    () => store.createUnfundedNeed("user-one", orgOne, { ...input.value, title: "Different rural clean water need" }, key),
    error => error.code === "NEED_IDEMPOTENCY_KEY_REUSED"
  );
  const own = await store.listUnfundedNeeds("user-one", orgOne);
  assert.ok(own.data.some(item => item.id === created.id));
  const other = await store.listUnfundedNeeds("user-two", orgTwo);
  assert.equal(other.count, 0);
  await assert.rejects(
    () => runtime.query("UPDATE need_evidence SET review_status = 'verified'"),
    /permission denied/
  );
  const queue = await listNeedEvidenceReviewQueue(reviewerPool, { limit: 10, offset: 0 });
  assert.ok(queue.data.some(item => item.id === created.evidence[0].id));
  const curatorMembershipView = await reviewerPool.query("SELECT organization_id, principal_id FROM organization_memberships");
  assert.equal(curatorMembershipView.rowCount, 0, "curators must not inherit tenant membership visibility");
  const reviewKey = "123e4567-e89b-42d3-a456-426614174097";
  const decision = await decideNeedEvidence(reviewerPool, {
    evidenceId: created.evidence[0].id,
    reviewer: "curator-one",
    decision: "verified",
    note: "Official source reviewed and content hash recorded.",
    idempotencyKey: reviewKey
  });
  assert.equal(decision.decision, "verified");
  const decisionReplay = await decideNeedEvidence(reviewerPool, {
    evidenceId: created.evidence[0].id,
    reviewer: "curator-one",
    decision: "verified",
    note: "Official source reviewed and content hash recorded.",
    idempotencyKey: reviewKey
  });
  assert.equal(decisionReplay.replayed, true);
  await assert.rejects(
    () => reviewerPool.query(
      "UPDATE need_evidence SET review_status = 'rejected', reviewed_by = 'curator-two', reviewed_at = now() WHERE id = $1",
      [created.evidence[0].id]
    ),
    /need_evidence_review_is_immutable/
  );
  await assert.rejects(
    () => decideNeedEvidence(reviewerPool, {
      evidenceId: created.evidence[0].id,
      reviewer: "curator-two",
      decision: "rejected",
      note: "Conflicting decision must not overwrite the review.",
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174096"
    }),
    error => error.code === "NEED_EVIDENCE_ALREADY_REVIEWED"
  );
  await admin.query(
    `INSERT INTO need_evidence
      (organization_id, need_id, source_url, content_hash, source_type, review_status, submitted_by)
     VALUES ($1,$2,'https://evidence.example/pending','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','research','pending','user-one')`,
    [orgOne, created.id]
  );

  const publicConsentAfterReview = await store.grantNeedSharingConsent(
    "user-one", orgOne, created.id, {
      sharingScope: "public",
      purpose: "Publish this verified need for discovery by organizations and funding partners.",
      expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
      audienceOrganizationIds: []
    }, "123e4567-e89b-42d3-a456-426614174077"
  );
  assert.equal(publicConsentAfterReview.action, "granted");
  await assert.rejects(
    () => runtime.query("SELECT * FROM need_sharing_consent_current"),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("SELECT * FROM need_consortium_invitation_current"),
    /permission denied/
  );
  const publicSharedNeeds = await store.listSharedNeeds("user-three", orgThree);
  const publicSharedNeed = publicSharedNeeds.data.find(item => item.id === created.id);
  assert.ok(publicSharedNeed, "publicly consented need should be visible to an unrelated tenant");
  assert.equal(publicSharedNeed.verified_evidence.length, 1, "pending evidence must never be exposed");
  const publicRevocation = await store.revokeNeedSharingConsent(
    "user-one", orgOne, created.id, "public", "123e4567-e89b-42d3-a456-426614174076"
  );
  assert.equal(publicRevocation.action, "revoked");
  const publicAfterRevocation = await store.listSharedNeeds("user-three", orgThree);
  assert.equal(publicAfterRevocation.data.some(item => item.id === created.id), false);

  const consortiumConsentAfterReview = await store.grantNeedSharingConsent(
    "user-one", orgOne, created.id, {
      sharingScope: "consortium",
      purpose: "Share this verified need only with the named implementation consortium.",
      expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
      audienceOrganizationIds: [orgTwo]
    }, "123e4567-e89b-42d3-a456-426614174075"
  );
  const consortiumInvitationAfterReview = await store.inviteNeedConsortiumPartner(
    "user-one", orgOne, created.id, consortiumConsentAfterReview.id, orgTwo,
    "123e4567-e89b-42d3-a456-426614174074"
  );
  const consortiumAcceptanceAfterReview = await store.respondToNeedConsortiumInvitation(
    "user-two-admin", orgTwo, consortiumInvitationAfterReview.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174073"
  );
  assert.equal(consortiumAcceptanceAfterReview.action, "accepted");
  const consortiumSharedNeeds = await store.listSharedNeeds("user-two", orgTwo);
  const consortiumSharedNeed = consortiumSharedNeeds.data.find(item => item.id === created.id);
  assert.ok(consortiumSharedNeed, "accepted consortium partner should see the need");
  assert.equal(consortiumSharedNeed.verified_evidence.length, 1);
  const unrelatedConsortiumNeeds = await store.listSharedNeeds("user-three", orgThree);
  assert.equal(unrelatedConsortiumNeeds.data.some(item => item.id === created.id), false);
  const invitationAccessRevocation = await store.revokeNeedConsortiumInvitation(
    "user-one", orgOne, created.id, consortiumInvitationAfterReview.invitation_id,
    "123e4567-e89b-42d3-a456-426614174072"
  );
  assert.equal(invitationAccessRevocation.action, "revoked");
  const afterInvitationRevocation = await store.listSharedNeeds("user-two", orgTwo);
  assert.equal(afterInvitationRevocation.data.some(item => item.id === created.id), false);
  const consortiumConsentRevocation = await store.revokeNeedSharingConsent(
    "user-one", orgOne, created.id, "consortium", "123e4567-e89b-42d3-a456-426614174071"
  );
  assert.equal(consortiumConsentRevocation.action, "revoked");

  const cohortExpiry = new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString();
  await store.grantNeedSharingConsent("user-one", orgOne, created.id, {
    sharingScope: "public",
    purpose: "Include this independently verified need in privacy-preserving public network analytics.",
    expiresAt: cohortExpiry,
    audienceOrganizationIds: []
  }, "123e4567-e89b-42d3-a456-426614174070");

  const cohortSources = [
    { organizationId: orgFour, principalId: "user-four", slug: "four", beneficiaries: 500,
      createKey: "123e4567-e89b-42d3-a456-426614174069", reviewKey: "123e4567-e89b-42d3-a456-426614174068", consentKey: "123e4567-e89b-42d3-a456-426614174067" },
    { organizationId: orgFive, principalId: "user-five", slug: "five", beneficiaries: 12000,
      createKey: "123e4567-e89b-42d3-a456-426614174066", reviewKey: "123e4567-e89b-42d3-a456-426614174065", consentKey: "123e4567-e89b-42d3-a456-426614174064" },
    { organizationId: orgSix, principalId: "user-six", slug: "six", beneficiaries: 80000,
      createKey: "123e4567-e89b-42d3-a456-426614174063", reviewKey: "123e4567-e89b-42d3-a456-426614174062", consentKey: "123e4567-e89b-42d3-a456-426614174061" },
    { organizationId: orgSeven, principalId: "user-seven", slug: "seven", beneficiaries: 150000,
      createKey: "123e4567-e89b-42d3-a456-426614174060", reviewKey: "123e4567-e89b-42d3-a456-426614174059", consentKey: "123e4567-e89b-42d3-a456-426614174058" }
  ];
  for (const source of cohortSources.slice(0, 3)) {
    const cohortInput = validateNeedSubmission({
      ...input.value,
      title: `Rural clinic water access cohort ${source.slug}`,
      problemStatement: `Rural clinics in the ${source.slug} cohort require reliable clean-water treatment and verified implementation support across underserved communities.`,
      category: "health",
      geographies: ["KE"],
      beneficiaryEstimate: source.beneficiaries,
      sharingScope: "private",
      evidence: [{
        sourceUrl: `https://evidence.example.org/network-${source.slug}`,
        contentHash: createHash("sha256").update(`network-cohort-${source.slug}`).digest("hex"),
        sourceType: "official"
      }]
    });
    assert.equal(cohortInput.ok, true);
    const cohortNeed = await store.createUnfundedNeed(
      source.principalId, source.organizationId, cohortInput.value, source.createKey
    );
    await decideNeedEvidence(reviewerPool, {
      evidenceId: cohortNeed.evidence[0].id,
      reviewer: "curator-one",
      decision: "verified",
      note: "Official source reviewed for aggregate cohort testing.",
      idempotencyKey: source.reviewKey
    });
    await store.grantNeedSharingConsent(source.principalId, source.organizationId, cohortNeed.id, {
      sharingScope: "public",
      purpose: "Include verified cohort data in privacy-preserving network analytics.",
      expiresAt: cohortExpiry,
      audienceOrganizationIds: []
    }, source.consentKey);
  }
  const suppressedInsights = await store.listPublicNetworkInsights("user-three", orgThree);
  assert.equal(suppressedInsights.data.some(row => row.category === "health" && row.geography === "KE"), false,
    "four distinct organizations must not release an aggregate bucket");
  const fifth = cohortSources[3];
  const fifthInput = validateNeedSubmission({
    ...input.value,
    title: "Rural clinic water access cohort seven",
    problemStatement: "Rural clinics in the seven cohort require reliable clean-water treatment and verified implementation support across underserved communities.",
    category: "health",
    geographies: ["KE"],
    beneficiaryEstimate: fifth.beneficiaries,
    sharingScope: "private",
    evidence: [{
      sourceUrl: "https://evidence.example.org/network-seven",
      contentHash: createHash("sha256").update("network-cohort-seven").digest("hex"),
      sourceType: "official"
    }]
  });
  assert.equal(fifthInput.ok, true);
  const fifthNeed = await store.createUnfundedNeed("user-seven", orgSeven, fifthInput.value, fifth.createKey);
  await decideNeedEvidence(reviewerPool, {
    evidenceId: fifthNeed.evidence[0].id,
    reviewer: "curator-one",
    decision: "verified",
    note: "Official source reviewed for aggregate cohort testing.",
    idempotencyKey: fifth.reviewKey
  });
  await store.grantNeedSharingConsent("user-seven", orgSeven, fifthNeed.id, {
    sharingScope: "public",
    purpose: "Include verified cohort data in privacy-preserving network analytics.",
    expiresAt: cohortExpiry,
    audienceOrganizationIds: []
  }, fifth.consentKey);
  const releasedInsights = await store.listPublicNetworkInsights("user-three", orgThree);
  const releasedCohort = releasedInsights.data.find(row => row.category === "health" && row.geography === "KE");
  assert.ok(releasedCohort, "five distinct organizations should release the aggregate bucket");
  assert.equal(releasedInsights.minimumCohort, 5);
  assert.deepEqual(releasedCohort, {
    category: "health",
    geography: "KE",
    organization_cohort_band: "5-9",
    beneficiary_scale_band: "10k_99k",
    urgency_band: "high"
  }, "aggregate output must contain only fixed categories and coarse bands");

  const audit = await store.listAuditEvents("user-one", orgOne, { limit: 100, offset: 0 });
  assert.ok(audit.some(event => event.action === "need.submitted" && event.resource_id === created.id));
  assert.ok(audit.some(event => event.action === "need.sharing_consent.granted"));
  assert.ok(audit.some(event => event.action === "need.sharing_consent.revoked"));
  assert.ok(audit.some(event => event.action === "need.consortium_invitation.sent"));
  assert.ok(audit.some(event => event.action === "need.consortium_invitation.revoked"));
  const recipientAudit = await store.listAuditEvents("user-two-admin", orgTwo, { limit: 100, offset: 0 });
  assert.ok(recipientAudit.some(event => event.action === "need.consortium_invitation.accepted"));
});

test("catalogue query indexes cover applicant filters and supported stable sort orders", { skip: !enabled }, async () => {
  const result = await runtime.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'opportunities'"
  );
  const names = new Set(result.rows.map(row => row.indexname));
  for (const name of [
    "opportunities_applicant_types_gin_idx",
    "opportunities_deadline_asc_page_idx",
    "opportunities_deadline_desc_page_idx",
    "opportunities_updated_desc_page_idx",
    "opportunities_name_asc_page_idx"
  ]) {
    assert.ok(names.has(name), `expected catalogue query index ${name}`);
  }
});

test("PostgreSQL catalogue import persists provenance and serves normalized public records", { skip: !enabled }, async () => {
  const page = await store.listOpportunities({ query: "open-source", limit: 10, offset: 0 });
  assert.equal(page.count, 3);
  assert.ok(page.data.some(item => item.id === "nlnet-open-call-2027-01"));
  const literalPercent = await store.listOpportunities({ query: "%", limit: 10 });
  const literalUnderscore = await store.listOpportunities({ query: "_", limit: 10 });
  assert.equal(literalPercent.count, 0, "percent signs must be treated as literal search text");
  assert.equal(literalUnderscore.count, 0, "underscores must be treated as literal search text");
  const sortedPage = await store.listOpportunities({ sort: "name_asc", limit: 10 });
  assert.deepEqual(
    sortedPage.data.map(item => item.name),
    [...sortedPage.data.map(item => item.name)].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))
  );
  const datedPage = await store.listOpportunities({ deadlineFrom: "2027-01-01", deadlineTo: "2027-12-31", limit: 10 });
  assert.ok(datedPage.data.every(item => item.deadline && item.deadline.slice(0, 10) >= "2027-01-01" && item.deadline.slice(0, 10) <= "2027-12-31"));
  await assert.rejects(() => store.listOpportunities({ deadlineFrom: "2027-02-30" }), /valid YYYY-MM-DD/);
  const nlnet = await store.getOpportunity("nlnet-open-call-2027-01");
  assert.equal(nlnet.funder, "NLnet Foundation");
  assert.equal(nlnet.summary, "Funding for open-source internet infrastructure, privacy-enhancing technologies, security, and collaborative research. Applicants should verify the selected fund's current eligibility rules and call timetable.");
  assert.equal(nlnet.verificationStatus, "unverified");
  assert.equal(nlnet.minGrantEur, 5000);
  assert.equal(nlnet.sourceUrl, "https://nlnet.nl/propose/");
  const snapshots = await runtime.query("SELECT count(*)::int AS count FROM opportunity_snapshots");
  assert.equal(snapshots.rows[0].count, 3);
  const targetOpportunity = await admin.query(
    "SELECT id FROM opportunities WHERE external_id = $1",
    ["nlnet-open-call-2027-01"]
  );
  assert.ok(targetOpportunity.rows[0]);
  await admin.query("UPDATE opportunities SET next_review_at = now() + interval '30 days'");
  await admin.query("UPDATE opportunities SET next_review_at = now() WHERE id = $1", [targetOpportunity.rows[0].id]);
  const monitor = await verifyDueSources(monitorPool, {
    limit: 1,
    fetcher: async sourceUrl => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { etag: '"sample-v1"' },
      body: Buffer.from("<html><title>Official programme</title><p>Applications close 30 June 2027. Grant funding up to EUR 50000. Applications are now open. Eligible applicants: registered non-profit organisations and universities.</p></html>"),
      finalUrl: sourceUrl,
      reachable: true,
      unsupportedContent: false
    })
  });
  assert.equal(monitor.checked, 1);
  assert.equal(monitor.results[0].reachable, true, JSON.stringify(monitor.results[0]));
  const monitored = await admin.query(
    "SELECT source_health_status, verification_status, last_source_http_status FROM opportunities WHERE id = $1",
    [monitor.results[0].id]
  );
  assert.equal(monitored.rows[0].source_health_status, "reachable");
  assert.equal(monitored.rows[0].verification_status, "unverified");
  assert.equal(monitored.rows[0].last_source_http_status, 200);
  const extractedSignalCandidates = await admin.query(
    "SELECT id, field, candidate_value FROM opportunity_signal_candidates WHERE opportunity_id = $1 ORDER BY field",
    [monitor.results[0].id]
  );
  assert.ok(extractedSignalCandidates.rows.some(candidate => candidate.field === "deadline_date"));
  assert.ok(extractedSignalCandidates.rows.some(candidate => candidate.field === "funding_amount"));
  assert.ok(extractedSignalCandidates.rows.some(candidate => candidate.field === "programme_status_signal"));
  assert.ok(extractedSignalCandidates.rows.some(candidate => candidate.field === "applicant_eligibility_signal"));
  const signalQueue = await listOpportunitySignalReviewQueue(reviewerPool, { field: "deadline_date", limit: 20 });
  const deadlineCandidate = extractedSignalCandidates.rows.find(candidate => candidate.field === "deadline_date");
  assert.ok(signalQueue.data.some(candidate => candidate.id === deadlineCandidate.id));
  const firstSignalDecision = await decideOpportunitySignal(reviewerPool, {
    candidateId: deadlineCandidate.id,
    reviewer: "curator-one",
    decision: "verified",
    normalizedValue: { date: "2027-06-30" },
    note: "The official programme page states the closing date explicitly.",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174050"
  });
  assert.equal(firstSignalDecision.decision, "verified");
  assert.ok(firstSignalDecision.signalId);
  const firstSignalHistory = await listOpportunitySignalReviewHistory(reviewerPool, deadlineCandidate.id);
  assert.equal(firstSignalHistory.data.length, 1);
  assert.equal(firstSignalHistory.data[0].decision, "verified");
  assert.equal(firstSignalHistory.data[0].normalized_value.date, "2027-06-30");
  assert.equal(firstSignalHistory.data[0].source_url, "https://nlnet.nl/propose/");
  const firstVerifiedSignals = await listOpportunitySignals(runtime, "nlnet-open-call-2027-01");
  assert.equal(firstVerifiedSignals.data.length, 1, JSON.stringify(firstVerifiedSignals.data));
  assert.equal(firstVerifiedSignals.data[0].normalized_value.date, "2027-06-30");
  const filteredCatalogue = await store.listOpportunities({
    verification: "unverified",
    sourceHealth: "reachable",
    limit: 10
  });
  assert.ok(filteredCatalogue.data.some(item =>
    item.verificationStatus === "unverified" &&
    item.sourceHealthStatus === "reachable"
  ));
  const publicRecord = await store.getOpportunity(monitor.results[0].id);
  assert.equal(publicRecord.sourceHealthStatus, "reachable");
  assert.equal(publicRecord.lastSourceHttpStatus, 200);
  assert.ok(publicRecord.lastSourceCheckAt);
  await admin.query(
    "UPDATE opportunities SET verification_status = 'verified', last_verified_at = now(), next_review_at = now() WHERE id = $1",
    [monitor.results[0].id]
  );
  await admin.query("UPDATE opportunities SET next_review_at = now() + interval '30 days'");
  await admin.query("UPDATE opportunities SET next_review_at = now() WHERE id = $1", [monitor.results[0].id]);
  const changedCheck = await verifyDueSources(monitorPool, {
    limit: 1,
    fetcher: async sourceUrl => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { etag: '"sample-v2"' },
      body: Buffer.from("<html><title>Changed official programme</title><p>Applications close 31 July 2027. Grant funding up to EUR 75000. Applications are now open. Eligible applicants: registered non-profit organisations and universities.</p></html>"),
      finalUrl: sourceUrl,
      reachable: true,
      unsupportedContent: false
    })
  });
  assert.equal(changedCheck.results[0].sourceChanged, true);
  const staleSignals = await listOpportunitySignals(runtime, "nlnet-open-call-2027-01");
  assert.equal(staleSignals.data.length, 0, "source changes must invalidate previously verified signal projections");
  const latestDeadlineCandidate = await admin.query(
    `SELECT id FROM opportunity_signal_candidates
      WHERE opportunity_id = $1 AND field = 'deadline_date'
        AND source_snapshot_id = (
          SELECT id FROM opportunity_snapshots WHERE opportunity_id = $1
           ORDER BY captured_at DESC, id DESC LIMIT 1
        )
      ORDER BY created_at DESC LIMIT 1`,
    [monitor.results[0].id]
  );
  assert.ok(latestDeadlineCandidate.rows[0]);
  const refreshedSignalDecision = await decideOpportunitySignal(reviewerPool, {
    candidateId: latestDeadlineCandidate.rows[0].id,
    reviewer: "curator-one",
    decision: "verified",
    normalizedValue: { date: "2027-07-31" },
    note: "The refreshed official page states the revised closing date.",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174051"
  });
  assert.equal(refreshedSignalDecision.decision, "verified");
  const refreshedSignals = await listOpportunitySignals(runtime, "nlnet-open-call-2027-01");
  assert.equal(refreshedSignals.data.length, 1);
  assert.equal(refreshedSignals.data[0].normalized_value.date, "2027-07-31");
  const staleRecord = await admin.query(
    "SELECT verification_status, last_verified_at FROM opportunities WHERE id = $1",
    [monitor.results[0].id]
  );
  assert.equal(staleRecord.rows[0].verification_status, "stale");
  assert.equal(staleRecord.rows[0].last_verified_at, null);
  await admin.query(
    "UPDATE opportunities SET verification_status = 'unverified', last_verified_at = NULL WHERE id = $1",
    [monitor.results[0].id]
  );
  await assert.rejects(
    () => admin.query("UPDATE opportunity_snapshots SET extraction_version = 'tampered' WHERE opportunity_id = (SELECT id FROM opportunities LIMIT 1)"),
    /opportunity_snapshots_are_append_only/
  );
  await assert.rejects(
    () => admin.query("DELETE FROM opportunity_snapshots WHERE opportunity_id = (SELECT id FROM opportunities LIMIT 1)"),
    /opportunity_snapshots_are_append_only/
  );
});

test("PostgreSQL-backed HTTP catalogue and matching routes use database records", { skip: !enabled }, async () => {
  const port = await freePort();
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = "opengrant_app";
  runtimeUrl.password = "integration-only-secret";
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      STORAGE_DRIVER: "postgres",
      DATABASE_URL: runtimeUrl.toString(),
      OIDC_ISSUER: "https://issuer.example",
      OIDC_AUDIENCE: "opengrant-api",
      OIDC_JWKS_URL: "https://issuer.example/.well-known/jwks.json"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`postgres_server_start_timeout: ${stderr}`)), 12_000);
      const inspect = () => {
        if (stdout.includes("OpenGrant Atlas listening")) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on("data", inspect);
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", code => {
        clearTimeout(timeout);
        reject(new Error(`postgres_server_exited_early_${code}: ${stderr}`));
      });
      inspect();
    });
    const base = `http://127.0.0.1:${port}`;
    const list = await fetch(`${base}/api/opportunities?q=open-source&limit=2`);
    const page = await list.json();
    assert.equal(list.status, 200);
    assert.equal(page.count, 3);
    assert.equal(page.data.length, 2);
    assert.equal(page.data[0].verificationStatus, "unverified");

    const detail = await fetch(`${base}/api/opportunities/nlnet-open-call-2027-01`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).data.funder, "NLnet Foundation");
    const verifiedSignals = await fetch(`${base}/api/opportunities/nlnet-open-call-2027-01/signals`);
    assert.equal(verifiedSignals.status, 200);
    const verifiedSignalPayload = await verifiedSignals.json();
    assert.equal(verifiedSignalPayload.data.length, 1);
    assert.equal(verifiedSignalPayload.data[0].field, "deadline_date");
    assert.equal(verifiedSignalPayload.data[0].normalized_value.date, "2027-07-31");
    assert.equal(verifiedSignalPayload.data[0].source_url, "https://nlnet.nl/propose/");

    const match = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        themes: ["open-source", "privacy"],
        applicantType: "company",
        openSource: true,
        licenseSpdx: "AGPL-3.0-or-later",
        evidence: []
      })
    });
    assert.equal(match.status, 200);
    assert.equal((await match.json()).count, 3);

    const audit = await fetch(`${base}/api/audit`);
    assert.equal(audit.status, 401);

    const complianceWorkspace = await fetch(`${base}/api/compliance/assessments`, {
      headers: { "x-organization-id": orgOne }
    });
    assert.equal(complianceWorkspace.status, 401, "compliance workspace routes require OIDC authentication");
    const complianceSummary = await fetch(`${base}/api/compliance/summary`, {
      headers: { "x-organization-id": orgOne }
    });
    assert.equal(complianceSummary.status, 401, "compliance summary requires OIDC authentication");
    const complianceTaskUpdate = await fetch(`${base}/api/compliance/assessments/${orgOne}/tasks/${orgTwo}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-organization-id": orgOne },
      body: JSON.stringify({ status: "complete", expectedVersion: 1 })
    });
    assert.equal(complianceTaskUpdate.status, 401, "task mutations require OIDC authentication");
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2_000);
    });
  }
});

test("real PostgreSQL RLS isolates tenants over a reused pooled connection", { skip: !enabled }, async () => {
  const createdOne = await store.createProject("user-one", orgOne, { name: "Tenant One Project" }, "req-one");
  const createdTwo = await store.createProject("user-two", orgTwo, { name: "Tenant Two Project" }, "req-two");

  const one = await store.listProjects("user-one", orgOne, { limit: 1 });
  const two = await store.listProjects("user-two", orgTwo, { limit: 1 });
  assert.deepEqual(one.data.map(row => row.id), [createdOne.id]);
  assert.deepEqual(two.data.map(row => row.id), [createdTwo.id]);
  assert.equal(one.count, 1);
  assert.equal(one.hasMore, false);

  const rawClient = await runtime.connect();
  try {
    await rawClient.query("BEGIN");
    await rawClient.query(
      "SELECT set_config('app.principal_id', $1, true), set_config('app.organization_id', $2, true)",
      ["user-two", orgTwo]
    );
    const visible = await rawClient.query("SELECT id, organization_id FROM projects ORDER BY id");
    assert.ok(visible.rows.some(row => row.id === createdTwo.id));
    assert.ok(visible.rows.every(row => row.organization_id === orgTwo));
    assert.ok(!visible.rows.some(row => row.id === createdOne.id));
    await rawClient.query("COMMIT");
  } catch (error) {
    try { await rawClient.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    rawClient.release();
  }

  await assert.rejects(
    () => store.listProjects("user-two", orgOne),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );

  const role = await runtime.query(
    "SELECT current_user, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user"
  );
  assert.equal(role.rows[0].rolsuper, false);
  assert.equal(role.rows[0].rolbypassrls, false);
});

test("tenant audit chain verifier validates sequence links and event hashes", { skip: !enabled }, async () => {
  const before = await store.verifyAuditChain("user-one", orgOne);
  const project = await store.createProject("user-one", orgOne, { name: "Chain Verification Project" }, "req-chain-project");
  await store.addProjectEvidence("user-one", orgOne, project.id, {
    type: "demo", title: "Chain evidence", reference: "https://example.org/chain"
  }, "req-chain-evidence");
  const result = await store.verifyAuditChain("user-one", orgOne);
  assert.equal(result.valid, true);
  assert.equal(result.complete, true);
  assert.equal(result.checked, before.checked + 2);
  assert.equal(result.lastSequence, String(BigInt(before.lastSequence) + 2n));
  assert.match(result.lastHash, /^[a-f0-9]{64}$/);
});

test("project, evidence, and matching mutations append ordered tenant audit events", { skip: !enabled }, async () => {
  const project = await store.createProject("user-two", orgTwo, { name: "Audited Project" }, "req-project");
  await store.addProjectEvidence("user-two", orgTwo, project.id, {
    type: "demo",
    title: "Public demo",
    reference: "https://example.org/demo"
  }, "req-evidence");
  await store.recordMatchRun("user-two", orgTwo, project.id, {
    algorithmVersion: "matching-v1",
    inputFingerprint: "a".repeat(64),
    catalogueFingerprint: "b".repeat(64),
    results: []
  }, "req-match");
  const events = (await store.listAuditEvents("user-two", orgTwo, { limit: 10 }))
    .filter(event => ["req-match", "req-evidence", "req-project"].includes(event.request_id));
  assert.deepEqual(events.map(event => event.action), [
    "project.match_completed",
    "project.evidence_added",
    "project.created"
  ]);
  const sequences = events.map(event => Number(event.sequence_no));
  assert.deepEqual(sequences, [sequences[0], sequences[0] - 1, sequences[0] - 2]);
  await assert.rejects(
    () => store.listAuditEvents("user-one", orgTwo),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
});

test("audit records are hash-linked, readable only in tenant context, and immutable", { skip: !enabled }, async () => {
  const events = (await store.listAuditEvents("user-one", orgOne))
    .sort((left, right) => Number(left.sequence_no) - Number(right.sequence_no));
  assert.ok(events.length >= 1);
  const canonical = value => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  };
  let previousHash = null;
  for (const [index, event] of events.entries()) {
    assert.equal(event.sequence_no, String(index + 1));
    assert.equal(event.previous_hash, previousHash);
    const expected = createHash("sha256").update(canonical({
      organizationId: orgOne,
      sequence: String(event.sequence_no),
      principalId: event.actor_principal_id,
      action: event.action,
      resourceType: event.resource_type,
      resourceId: event.resource_id,
      requestId: event.request_id,
      payload: event.payload,
      previousHash: event.previous_hash,
      occurredAt: event.occurred_at.toISOString()
    })).digest("hex");
    assert.equal(event.event_hash, expected);
    previousHash = event.event_hash;
  }

  const event = events[0];
  await assert.rejects(
    () => runtime.query("UPDATE audit_events SET action = 'tampered' WHERE id = $1", [event.id]),
    error => error.code === "42501"
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM audit_events WHERE id = $1", [event.id]),
    error => error.code === "42501"
  );
  await assert.rejects(
    () => admin.query("UPDATE audit_events SET action = 'tampered' WHERE id = $1", [event.id]),
    /audit_events_are_append_only/
  );
  await assert.rejects(
    () => admin.query("DELETE FROM audit_events WHERE id = $1", [event.id]),
    /audit_events_are_append_only/
  );
});

test("database trigger rejects a broken audit sequence or previous hash", { skip: !enabled }, async () => {
  const client = await runtime.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.principal_id',$1,true), set_config('app.organization_id',$2,true)",
      ["user-one", orgOne]
    );
    await assert.rejects(
      () => client.query(
        `INSERT INTO audit_events
          (organization_id, sequence_no, actor_principal_id, action, resource_type,
           resource_id, payload, previous_hash, event_hash, occurred_at)
         VALUES ($1,99,$2,'invalid.event','project','fake','{}',NULL,$3,now())`,
        [orgOne, "user-one", "a".repeat(64)]
      ),
      /audit_event_sequence_mismatch/
    );
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
});


test("human source review queue is auditable and never silently verifies catalogue facts", { skip: !enabled }, async () => {
  const selected = await admin.query(
    "SELECT id, verification_status FROM opportunities ORDER BY id LIMIT 1"
  );
  const opportunity = selected.rows[0];
  await monitorPool.query(
    `UPDATE opportunities
        SET source_review_status = 'pending',
            source_review_reason = 'source_changed',
            source_health_status = 'reachable',
            source_reviewed_by = NULL,
            source_reviewed_at = NULL,
            source_review_notes = ''
      WHERE id = $1`,
    [opportunity.id]
  );
  const reviewerRoleState = await reviewerPool.query(`
    SELECT role.rolsuper, role.rolbypassrls,
           pg_has_role(current_user, 'opengrant_reviewer', 'member') AS reviewer_member,
           has_column_privilege(current_user, 'opportunities', 'source_review_status', 'UPDATE') AS can_update_review,
           has_column_privilege(current_user, 'opportunities', 'amount_min', 'UPDATE') AS can_update_grant_amount
      FROM pg_roles role
     WHERE role.rolname = current_user
  `);
  assert.equal(reviewerRoleState.rows[0].rolsuper, false);
  assert.equal(reviewerRoleState.rows[0].rolbypassrls, false);
  assert.equal(reviewerRoleState.rows[0].reviewer_member, true);
  assert.equal(reviewerRoleState.rows[0].can_update_review, true);
  assert.equal(reviewerRoleState.rows[0].can_update_grant_amount, false);
  const queue = await listSourceReviewQueue(reviewerPool, { limit: 10 });
  const queuedOpportunity = queue.find(item => item.id === opportunity.id);
  assert.ok(queuedOpportunity);
  assert.ok(queuedOpportunity.latest_snapshot_id);
  const filteredQueue = await listSourceReviewQueue(reviewerPool, {
    limit: 10, reason: "source_changed", sourceHealth: "reachable"
  });
  assert.ok(filteredQueue.some(item => item.id === opportunity.id));
  const filteredQueueCount = await countSourceReviewQueue(reviewerPool, {
    reason: "source_changed", sourceHealth: "reachable"
  });
  assert.ok(filteredQueueCount >= 1);
  const decision = await decideSourceReview(reviewerPool, {
    opportunityId: opportunity.id,
    reviewer: "integration-curator",
    decision: "reviewed",
    notes: "Compared the official source snapshot and recorded the review outcome.",
    expectedSnapshotId: queuedOpportunity.latest_snapshot_id,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
  });
  assert.equal(decision.status, "reviewed");
  const replayedDecision = await decideSourceReview(reviewerPool, {
    opportunityId: opportunity.id,
    reviewer: "integration-curator",
    decision: "reviewed",
    notes: "Compared the official source snapshot and recorded the review outcome.",
    expectedSnapshotId: queuedOpportunity.latest_snapshot_id,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174099"
  });
  assert.equal(replayedDecision.replayed, true);
  assert.equal(replayedDecision.snapshotId, queuedOpportunity.latest_snapshot_id);
  await assert.rejects(
    () => decideSourceReview(reviewerPool, {
      opportunityId: opportunity.id,
      reviewer: "stale-curator",
      decision: "reopened",
      notes: "Attempted decision against an outdated evidence version.",
      expectedSnapshotId: "123e4567-e89b-42d3-a456-426614174000",
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174098"
    }),
    error => error.code === "SOURCE_SNAPSHOT_CHANGED"
  );
  const persisted = await admin.query(
    `SELECT source_review_status, source_reviewed_by, source_reviewed_at,
            source_review_notes, verification_status
       FROM opportunities WHERE id = $1`,
    [opportunity.id]
  );
  assert.equal(persisted.rows[0].source_review_status, "reviewed");
  assert.equal(persisted.rows[0].source_reviewed_by, "integration-curator");
  assert.ok(persisted.rows[0].source_reviewed_at);
  assert.equal(persisted.rows[0].source_review_notes, "Compared the official source snapshot and recorded the review outcome.");
  assert.equal(persisted.rows[0].verification_status, opportunity.verification_status,
    "a workflow review decision must not promote factual verification");
  const events = await admin.query(
    "SELECT decision, reviewer, source_snapshot_id FROM opportunity_review_events WHERE opportunity_id = $1 ORDER BY created_at, id",
    [opportunity.id]
  );
  assert.equal(events.rows.length, 2);
  assert.equal(events.rows[0].decision, "queued");
  assert.equal(events.rows[0].reviewer, "system");
  assert.equal(events.rows[1].decision, "reviewed");
  assert.equal(events.rows[1].reviewer, "integration-curator");

  assert.ok(events.rows.every(event => event.source_snapshot_id));
  const history = await listSourceReviewHistory(reviewerPool, opportunity.id, { limit: 1, offset: 0 });
  assert.equal(history.count, 2);
  assert.equal(history.data.length, 1);
  assert.equal(history.hasMore, true);
  assert.equal(history.data[0].decision, "reviewed");
  assert.equal(history.data[0].reviewer, "integration-curator");
  assert.ok(history.data[0].snapshot_source_url.startsWith("https://"));
  assert.match(history.data[0].snapshot_content_hash, /^[a-f0-9]{64}$/);
  const inspectedSnapshot = await getSourceReviewSnapshot(
    reviewerPool, opportunity.id, history.data[0].source_snapshot_id
  );
  assert.equal(inspectedSnapshot.id, history.data[0].source_snapshot_id);
  assert.match(inspectedSnapshot.content_hash, /^[a-f0-9]{64}$/);
  assert.ok(inspectedSnapshot.extracted_content && typeof inspectedSnapshot.extracted_content === "object");
  const secondHistoryPage = await listSourceReviewHistory(reviewerPool, opportunity.id, { limit: 1, offset: 1 });
  assert.equal(secondHistoryPage.data.length, 1);
  assert.equal(secondHistoryPage.hasMore, false);
  const summary = await getSourceReviewSummary(reviewerPool);
  assert.ok(summary.total_opportunities >= 1);
  assert.ok(summary.reviewed >= 1);
  assert.ok(Array.isArray(summary.pending_by_reason));
  assert.ok(Array.isArray(summary.source_health));
  assert.ok(Array.isArray(summary.verification));
  await assert.rejects(
    () => listSourceReviewHistory(reviewerPool, "missing-opportunity"),
    error => error.code === "OPPORTUNITY_NOT_FOUND"
  );
  await assert.rejects(
    () => reviewerPool.query("UPDATE opportunities SET amount_min = 123 WHERE id = $1", [opportunity.id]),
    /permission denied/
  );
  await assert.rejects(
    () => admin.query("UPDATE opportunity_review_events SET notes = 'tampered' WHERE opportunity_id = $1", [opportunity.id]),
    /opportunity_review_events_are_append_only/
  );
  await assert.rejects(
    () => admin.query("DELETE FROM opportunity_review_events WHERE opportunity_id = $1", [opportunity.id]),
    /opportunity_review_events_are_append_only/
  );
});


test("compliance workspaces persist tenant-isolated tasks with optimistic concurrency and audited updates", { skip: !enabled }, async () => {
  const assessmentInput = {
    jurisdiction: "US_FEDERAL",
    actor: "recipient",
    assessment: {
      rulesetVersion: "us-federal-test-v1",
      scopeStatus: "in_scope_candidate",
      tasks: [{
        id: "us-financial-management",
        title: "Maintain award-level financial management records",
        actor: "recipient",
        citation: "2 CFR § 200.302",
        applicability: "applicable",
        status: "not_assessed",
        requiredEvidence: ["Award-level ledger", "Reconciliation records"]
      }]
    }
  };
  const idempotencyKeyOne = "123e4567-e89b-42d3-a456-426614174010";
  const created = await store.createComplianceAssessment("user-one", orgOne, { ...assessmentInput, idempotencyKey: idempotencyKeyOne }, "req-compliance-create");
  assert.equal(created.task_count, 1);
  const replay = await store.createComplianceAssessment("user-one", orgOne, { ...assessmentInput, idempotencyKey: idempotencyKeyOne }, "req-compliance-retry");
  assert.equal(replay.id, created.id);
  assert.equal(replay.replayed, true);
  await admin.query("INSERT INTO organization_memberships (organization_id, principal_id, role) VALUES ($1,'user-one-other','editor')", [orgOne]);
  await assert.rejects(
    () => store.createComplianceAssessment("user-one-other", orgOne, { ...assessmentInput, idempotencyKey: idempotencyKeyOne }, "req-compliance-cross-principal"),
    error => error.code === "COMPLIANCE_IDEMPOTENCY_KEY_REUSED"
  );
  await assert.rejects(
    () => store.createComplianceAssessment("user-one", orgOne, {
      ...assessmentInput, idempotencyKey: idempotencyKeyOne, actor: "grant_maker"
    }, "req-compliance-conflict"),
    error => error.code === "COMPLIANCE_IDEMPOTENCY_KEY_REUSED"
  );
  const loaded = await store.getComplianceAssessment("user-one", orgOne, created.id);
  assert.equal(loaded.tasks.length, 1);
  assert.equal(loaded.tasks[0].status, "not_assessed");
  assert.equal(loaded.tasks[0].version, 1);
  const project = await admin.query(
    "INSERT INTO projects (organization_id, created_by, name) VALUES ($1,'user-one','Evidence Registry Test') RETURNING id",
    [orgOne]
  );
  const evidence = await admin.query(
    "INSERT INTO project_evidence (organization_id, project_id, evidence_type, title, reference_url, content_hash) VALUES ($1,$2,'financial_statement','Audited financial statement','https://example.org/evidence/annual-report.pdf',$3) RETURNING id",
    [orgOne, project.rows[0].id, createHash("sha256").update("audited-report").digest("hex")]
  );
  const evidenceLink = await store.linkComplianceTaskEvidence("user-one", orgOne, created.id, loaded.tasks[0].id, evidence.rows[0].id, "req-compliance-evidence-link");
  assert.equal(evidenceLink.review_status, "pending");
  await assert.rejects(
    () => store.reviewComplianceTaskEvidence("user-one-other", orgOne, evidenceLink.id, { reviewStatus: "accepted" }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  const evidenceReplay = await store.linkComplianceTaskEvidence("user-one", orgOne, created.id, loaded.tasks[0].id, evidence.rows[0].id, "req-compliance-evidence-retry");
  assert.equal(evidenceReplay.id, evidenceLink.id);
  assert.equal(evidenceReplay.replayed, true);
  const linkedEvidence = await store.listComplianceTaskEvidence("user-one", orgOne, created.id, loaded.tasks[0].id);
  assert.equal(linkedEvidence.length, 1);
  assert.equal(linkedEvidence[0].content_hash, createHash("sha256").update("audited-report").digest("hex"));
  const evidenceDecision = await store.reviewComplianceTaskEvidence("user-one", orgOne, evidenceLink.id, {
    reviewStatus: "accepted", reviewNote: "Source and hash checked against the approved record."
  }, "req-compliance-evidence-review");
  assert.equal(evidenceDecision.review_status, "accepted");
  await assert.rejects(
    () => store.reviewComplianceTaskEvidence("user-one", orgOne, evidenceLink.id, { reviewStatus: "rejected" }),
    error => error.code === "COMPLIANCE_EVIDENCE_ALREADY_REVIEWED"
  );
  await assert.rejects(
    () => runtime.query("UPDATE compliance_assessments SET scope_status = 'tampered' WHERE id = $1", [created.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("UPDATE compliance_tasks SET title = 'tampered' WHERE id = $1", [loaded.tasks[0].id]),
    /permission denied/
  );

  const updated = await store.updateComplianceTask("user-one", orgOne, created.id, loaded.tasks[0].id, {
    status: "in_progress",
    expectedVersion: 1,
    owner: "Finance Lead",
    dueDate: "2027-03-15",
    estimatedHours: 8,
    estimatedEffortCost: 360,
    currency: "USD"
  }, "req-compliance-task-update");
  assert.equal(updated.status, "in_progress");
  assert.equal(updated.version, 2);
  assert.equal(updated.owner, "Finance Lead");
  assert.equal(Number(updated.estimated_effort_cost), 360);

  const completed = await store.updateComplianceTask("user-one", orgOne, created.id, loaded.tasks[0].id, {
    status: "complete", expectedVersion: 2
  }, "req-compliance-task-complete");
  assert.equal(completed.version, 3);
  assert.equal(completed.owner, "Finance Lead", "omitted PATCH fields must preserve existing task metadata");
  assert.equal(new Date(completed.due_date).toISOString().slice(0, 10), "2027-03-15");
  await assert.rejects(
    () => store.updateComplianceTask("user-one", orgOne, created.id, loaded.tasks[0].id, {
      status: "in_progress", expectedVersion: 1
    }),
    error => error.code === "COMPLIANCE_TASK_VERSION_CONFLICT"
  );
  assert.equal(await store.getComplianceAssessment("user-two", orgTwo, created.id), null);

  const editorAssessment = await store.createComplianceAssessment("user-two", orgTwo, {
    ...assessmentInput, idempotencyKey: "123e4567-e89b-42d3-a456-426614174011"
  }, "req-compliance-editor-create");
  const editorLoaded = await store.getComplianceAssessment("user-two", orgTwo, editorAssessment.id);
  await assert.rejects(
    () => store.updateComplianceTask("user-two", orgTwo, editorAssessment.id, editorLoaded.tasks[0].id, {
      status: "not_applicable",
      reviewerApprovedNotApplicable: true,
      expectedVersion: 1
    }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  await assert.rejects(
    () => store.updateComplianceTask("user-two", orgTwo, editorAssessment.id, editorLoaded.tasks[0].id, {
      status: "not_applicable", expectedVersion: 1
    }),
    /Reviewer approval is required/
  );

  const overdueAssessment = await store.createComplianceAssessment("user-one", orgOne, {
    ...assessmentInput,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174012",
    assessment: {
      ...assessmentInput.assessment,
      tasks: [{
        id: "us-internal-controls",
        title: "Operate and document internal controls",
        actor: "recipient",
        citation: "2 CFR § 200.303",
        applicability: "applicable",
        status: "missing",
        requiredEvidence: ["Internal control narrative"],
        dueDate: "2020-01-01"
      }]
    }
  }, "req-compliance-overdue-create");
  const operations = await store.getComplianceOperationsSummary("user-one", orgOne);
  assert.equal(operations.metrics.active_tasks, 1);
  assert.equal(operations.metrics.overdue_tasks, 1);
  assert.equal(operations.metrics.unassigned_active_tasks, 1);
  assert.equal(operations.metrics.attention_required_tasks, 1);
  assert.equal(operations.overdueWorkItems.length, 1);
  assert.equal(operations.overdueWorkItems[0].assessment_id, overdueAssessment.id);
  assert.ok(operations.overdueWorkItems[0].days_overdue > 0);
  assert.equal(operations.tasksByStatus.complete, 1);
  assert.equal(operations.tasksByStatus.missing, 1);

  const listing = await store.listComplianceAssessments("user-one", orgOne);
  assert.ok(listing.data.some(item => item.id === created.id && item.task_count === 1 && item.completed_count === 1));
  const audit = (await store.listAuditEvents("user-one", orgOne, { limit: 100 }))
    .filter(item => ["req-compliance-create", "req-compliance-task-update", "req-compliance-task-complete"].includes(item.request_id));
  assert.deepEqual(audit.map(item => item.action), ["compliance.task_updated", "compliance.task_updated", "compliance.assessment_created"]);
});


test("partner capacity declarations are time-bounded, tenant-private, idempotent, and append-only", { skip: !enabled }, async () => {
  const now = Date.now();
  const input = {
    capability: "Emergency water treatment",
    sector: "water",
    geography: "KE",
    capacityQuantity: 12,
    capacityUnit: "deployment teams",
    windowStart: new Date(now - 60_000).toISOString(),
    windowEnd: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
    shareWithNetwork: false
  };
  await assert.rejects(
    () => store.declarePartnerCapacity("user-one", orgOne, { ...input, shareWithNetwork: true },
      "123e4567-e89b-42d3-a456-426614174055"),
    error => error.code === "PARTNER_CAPACITY_NETWORK_SHARING_REQUIRES_VERIFIED_PROFILE"
  );
  const key = "123e4567-e89b-42d3-a456-426614174050";
  const created = await store.declarePartnerCapacity("user-one", orgOne, input, key, "123e4567-e89b-42d3-a456-426614174051");
  assert.equal(created.action, "declared");
  assert.equal(created.replayed, false);
  const replay = await store.declarePartnerCapacity("user-one", orgOne, input, key);
  assert.equal(replay.replayed, true);
  assert.equal(replay.declaration_id, created.declaration_id);
  await assert.rejects(
    () => store.declarePartnerCapacity("user-two", orgOne, input, "123e4567-e89b-42d3-a456-426614174052"),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  const page = await store.listPartnerCapacity("user-one", orgOne, { includeHistory: true });
  assert.equal(page.data.some(row => row.declaration_id === created.declaration_id && row.currently_available), true);
  assert.equal(page.history.length, 1);
  const withdrawn = await store.withdrawPartnerCapacity("user-one", orgOne, created.declaration_id,
    "The deployment teams have been reassigned to another response.", "123e4567-e89b-42d3-a456-426614174053");
  assert.equal(withdrawn.action, "withdrawn");
  const withdrawnReplay = await store.withdrawPartnerCapacity("user-one", orgOne, created.declaration_id,
    "The deployment teams have been reassigned to another response.", "123e4567-e89b-42d3-a456-426614174053");
  assert.equal(withdrawnReplay.replayed, true);
  await assert.rejects(
    () => store.withdrawPartnerCapacity("user-one", orgOne, created.declaration_id,
      "Another withdrawal attempt.", "123e4567-e89b-42d3-a456-426614174054"),
    error => error.code === "PARTNER_CAPACITY_ALREADY_WITHDRAWN"
  );
  const finalPage = await store.listPartnerCapacity("user-one", orgOne, { includeHistory: true });
  const finalDeclaration = finalPage.data.find(row => row.declaration_id === created.declaration_id);
  assert.equal(finalDeclaration.action, "withdrawn");
  assert.equal(finalDeclaration.currently_available, false);
  assert.equal(finalPage.history.filter(row => row.declaration_id === created.declaration_id).length, 2);
  assert.equal((await store.listPartnerCapacity("user-two-admin", orgTwo)).data.length, 0);
  await assert.rejects(
    () => runtime.query("UPDATE partner_capacity_events SET action = 'withdrawn' WHERE declaration_id = $1", [created.declaration_id]),
    /permission denied/
  );
  const audit = await store.listAuditEvents("user-one", orgOne, { limit: 100 });
  assert.ok(audit.some(event => event.action === "partner.capacity_declared"));
  assert.ok(audit.some(event => event.action === "partner.capacity_withdrawn"));
});

test("partner profiles are private by default, discoverable only after verification, and tenant isolated", { skip: !enabled }, async () => {
  const evidence = [{
    title: "Official organization capability statement",
    sourceUrl: "https://partners.example.org/capabilities",
    contentHash: createHash("sha256").update("partner-capability-evidence").digest("hex"),
    sourceType: "official"
  }];
  const profile = await store.upsertPartnerProfile("user-one", orgOne, {
    publicName: "Verified Water Systems",
    legalName: "Verified Water Systems Ltd",
    websiteUrl: "https://partners.example.org",
    sectors: ["water", "health"],
    geographies: ["KE"],
    capabilities: ["water treatment", "rural infrastructure"],
    networkVisibility: "discoverable",
    evidence
  }, "req-partner-profile-create");
  assert.equal(profile.verification_status, "pending_review");
  assert.equal(profile.network_visibility, "discoverable");
  assert.equal((await store.listDiscoverablePartnerProfiles("user-two", orgTwo)).data.some(row => row.organization_id === orgOne), false);

  await assert.rejects(
    () => store.upsertPartnerProfile("user-two", orgTwo, {
      publicName: "Unauthorized", legalName: null, websiteUrl: null, sectors: [], geographies: [],
      capabilities: [], networkVisibility: "private", evidence: []
    }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  await assert.rejects(
    () => runtime.query("UPDATE partner_profiles SET verification_status = 'verified' WHERE organization_id = $1", [orgOne]),
    /permission denied/
  );

  await admin.query(
    "UPDATE partner_profiles SET verification_status = 'verified' WHERE organization_id = $1",
    [orgOne]
  );
  const discovered = await store.listDiscoverablePartnerProfiles("user-two", orgTwo, {
    sector: "water", geography: "KE", capability: "water treatment"
  });
  assert.equal(discovered.data.length, 1);
  assert.equal(discovered.data[0].organization_id, orgOne);
  assert.equal("legal_name" in discovered.data[0], false);
  assert.equal("evidence" in discovered.data[0], false);
  assert.equal((await store.getPartnerProfile("user-two-admin", orgTwo)), null);
  const privateProfile = await store.getPartnerProfile("user-one", orgOne);
  assert.equal(privateProfile.public_name, "Verified Water Systems");

  const changedProfile = await store.upsertPartnerProfile("user-one", orgOne, {
    publicName: "Verified Water Systems",
    legalName: "Verified Water Systems Ltd",
    websiteUrl: "https://partners.example.org",
    sectors: ["water", "health"],
    geographies: ["KE"],
    capabilities: ["water treatment", "rural infrastructure", "emergency logistics"],
    networkVisibility: "discoverable",
    evidence
  }, "req-partner-profile-material-change");
  assert.equal(changedProfile.verification_status, "pending_review");
  assert.equal((await store.listDiscoverablePartnerProfiles("user-two", orgTwo)).data.some(row => row.organization_id === orgOne), false);

  const reviewPage = await listPartnerProfileReviewQueue(reviewerPool, { limit: 20 });
  const reviewItem = reviewPage.data.find(row => row.organization_id === orgOne);
  assert.ok(reviewItem);
  assert.match(reviewItem.profileFingerprint, /^[a-f0-9]{64}$/);

  const changedAgain = await store.upsertPartnerProfile("user-one", orgOne, {
    publicName: "Verified Water Systems",
    legalName: "Verified Water Systems Ltd",
    websiteUrl: "https://partners.example.org",
    sectors: ["water", "health"],
    geographies: ["KE"],
    capabilities: ["water treatment", "rural infrastructure", "emergency logistics", "disaster recovery"],
    networkVisibility: "discoverable",
    evidence
  }, "req-partner-profile-change-after-queue");
  assert.equal(changedAgain.verification_status, "pending_review");
  await assert.rejects(
    () => decidePartnerProfileReview(reviewerPool, {
      organizationId: orgOne, reviewer: "curator-subject-1", decision: "verified",
      note: "Reviewed the official evidence and confirmed the declared capability scope.",
      expectedProfileFingerprint: reviewItem.profileFingerprint,
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174070"
    }),
    error => error.code === "PARTNER_PROFILE_SNAPSHOT_CHANGED"
  );

  const refreshedQueue = await listPartnerProfileReviewQueue(reviewerPool, { limit: 20 });
  const refreshedItem = refreshedQueue.data.find(row => row.organization_id === orgOne);
  const verified = await decidePartnerProfileReview(reviewerPool, {
    organizationId: orgOne, reviewer: "curator-subject-1", decision: "verified",
    note: "Reviewed the official evidence and confirmed the declared capability scope.",
    expectedProfileFingerprint: refreshedItem.profileFingerprint,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174069",
    requestId: "123e4567-e89b-42d3-a456-426614174068"
  });
  assert.equal(verified.verificationStatus, "verified");
  assert.equal(verified.replayed, false);
  const shareableCapacity = await store.declarePartnerCapacity("user-one", orgOne, {
    capability: "water treatment",
    sector: "water",
    geography: "KE",
    capacityQuantity: 3,
    capacityUnit: "field teams",
    windowStart: new Date(Date.now() - 60_000).toISOString(),
    windowEnd: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
    shareWithNetwork: true
  }, "123e4567-e89b-42d3-a456-426614174056");
  assert.equal(shareableCapacity.share_with_network, true);
  const verifiedReplay = await decidePartnerProfileReview(reviewerPool, {
    organizationId: orgOne, reviewer: "curator-subject-1", decision: "verified",
    note: "Reviewed the official evidence and confirmed the declared capability scope.",
    expectedProfileFingerprint: refreshedItem.profileFingerprint,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174069"
  });
  assert.equal(verifiedReplay.replayed, true);
  const revoked = await decidePartnerProfileReview(reviewerPool, {
    organizationId: orgOne, reviewer: "curator-subject-1", decision: "revoked",
    note: "The evidence is no longer current and the organization must submit updated proof.",
    expectedProfileFingerprint: refreshedItem.profileFingerprint,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174067"
  });
  assert.equal(revoked.verificationStatus, "stale");
  await assert.rejects(
    () => decidePartnerProfileReview(reviewerPool, {
      organizationId: orgOne, reviewer: "curator-subject-1", decision: "verified",
      note: "Attempt to re-verify without a new review cycle.",
      expectedProfileFingerprint: refreshedItem.profileFingerprint,
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174066"
    }),
    error => error.code === "PARTNER_PROFILE_REVIEW_STATE_CONFLICT"
  );
  const history = await listPartnerProfileVerificationHistory(reviewerPool, orgOne);
  assert.equal(history.data.length, 2);
  assert.equal(history.data[0].decision, "revoked");
  assert.equal(history.data[0].profile_snapshot.public_name, "Verified Water Systems");
  assert.equal(history.data[0].profile_snapshot.evidence[0].contentHash, evidence[0].contentHash);
  const tenantHistory = await store.listPartnerProfileVerificationHistory("user-one", orgOne);
  assert.equal(tenantHistory[0].decision, "revoked");
  assert.equal(tenantHistory[0].note.includes("no longer current"), true);
  await assert.rejects(
    () => store.listPartnerProfileVerificationHistory("user-two", orgTwo),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  assert.equal((await store.listDiscoverablePartnerProfiles("user-two", orgTwo)).data.some(row => row.organization_id === orgOne), false);
});

test("partner conflict disclosures are idempotent, admin-only, tenant-private, and immutable", { skip: !enabled }, async () => {
  const key = "123e4567-e89b-42d3-a456-426614174071";
  const input = {
    counterpartyOrganizationId: orgTwo,
    conflictType: "prior_contract",
    relationshipDescription: "The disclosing organization completed a paid implementation contract with the counterparty within the previous two years.",
    disposition: "declared",
    validUntil: null
  };
  const created = await store.createPartnerConflictDisclosure("user-one", orgOne, input, key, "123e4567-e89b-42d3-a456-426614174060");
  assert.equal(created.replayed, false);
  const replay = await store.createPartnerConflictDisclosure("user-one", orgOne, input, key, "req-conflict-replay");
  assert.equal(replay.id, created.id);
  assert.equal(replay.replayed, true);
  await assert.rejects(
    () => store.createPartnerConflictDisclosure("user-one", orgOne, { ...input, disposition: "recused" }, key),
    error => error.code === "PARTNER_CONFLICT_IDEMPOTENCY_KEY_REUSED"
  );
  assert.equal((await store.listPartnerConflictDisclosures("user-one", orgOne)).length >= 1, true);
  assert.equal((await store.listPartnerConflictDisclosures("user-two-admin", orgTwo)).length, 0);
  await assert.rejects(
    () => store.listPartnerConflictDisclosures("user-two", orgTwo),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  await assert.rejects(
    () => runtime.query("UPDATE partner_conflict_disclosure_events SET disposition = 'cleared' WHERE id = $1", [created.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM partner_conflict_disclosure_events WHERE id = $1", [created.id]),
    /permission denied/
  );
});


test("public partner directory uses a dedicated non-login read-only RLS projection owner", { skip: !enabled }, async () => {
  const roles = await admin.query(
    "SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('opengrant_runtime','opengrant_directory_reader') ORDER BY rolname"
  );
  const directory = await admin.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'opengrant_directory_reader'");
  const runtimeRole = await admin.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'opengrant_runtime'");
  assert.equal(directory.rows[0].rolcanlogin, false);
  assert.equal(directory.rows[0].rolsuper, false);
  assert.equal(directory.rows[0].rolbypassrls, true);
  assert.equal(runtimeRole.rows[0].rolbypassrls, false);
  const runtimeMembership = await admin.query("SELECT pg_has_role('opengrant_app', 'opengrant_directory_reader', 'member') AS is_member");
  assert.equal(runtimeMembership.rows[0].is_member, false);
  assert.ok(roles.rows.length >= 2);
  const viewOwner = await admin.query(
    "SELECT pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.relname = 'partner_directory_public'"
  );
  assert.equal(viewOwner.rows[0].owner, "opengrant_directory_reader");
});


test("opportunity candidates require version-bound approval from every verified source organization", { skip: !enabled }, async () => {
  async function createVerifiedNeed(principalId, organizationId, suffix, base) {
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

  const ownNeed = await createVerifiedNeed("user-one", orgOne, "Originator One", "01");
  const partnerNeed = await createVerifiedNeed("user-two-admin", orgTwo, "Originator Two", "02");

  const consent = await store.grantNeedSharingConsent("user-two-admin", orgTwo, partnerNeed.id, {
    sharingScope: "consortium",
    purpose: "Allow the named lead organization to review this verified need for joint opportunity formation.",
    expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
    audienceOrganizationIds: [orgOne]
  }, "123e4567-e89b-42d3-a456-426614174703");
  const invitation = await store.inviteNeedConsortiumPartner(
    "user-two-admin", orgTwo, partnerNeed.id, consent.id, orgOne,
    "123e4567-e89b-42d3-a456-426614174704"
  );
  await store.respondToNeedConsortiumInvitation(
    "user-one", orgOne, invitation.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174705"
  );

  const candidateInput = {
    title: "Community water resilience delivery coalition",
    concept: {
      problem: "Verified rural water access gaps require a coordinated infrastructure and local delivery response.",
      proposedOutcome: "Improve reliable access to safe water across participating communities.",
      deliveryApproach: ["local infrastructure", "community operations", "independent outcome verification"]
    },
    sourceNeedIds: [ownNeed.id, partnerNeed.id]
  };
  const candidate = await store.createFundingProgramConcept(
    "user-one", orgOne, candidateInput, "123e4567-e89b-42d3-a456-426614174706"
  );
  assert.equal(candidate.lifecycle_state, "awaiting_consent");
  assert.equal(candidate.approvalSummary.total_originators, 2);
  assert.equal(candidate.approvalSummary.approved_originators, 0);
  assert.equal(candidate.approvalSummary.source_access_valid, true);
  assert.equal(candidate.readyForPartnerOutreach, false);
  assert.equal(candidate.snapshot_sha256.length, 64);

  const replay = await store.createFundingProgramConcept(
    "user-one", orgOne, candidateInput, "123e4567-e89b-42d3-a456-426614174706"
  );
  assert.equal(replay.replayed, true);
  assert.equal(replay.id, candidate.id);

  await assert.rejects(
    () => store.recordFundingProgramConceptApproval("user-three", orgThree, {
      candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
      version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
    }, "123e4567-e89b-42d3-a456-426614174707"),
    error => error.code === "42501"
  );
  await assert.rejects(
    () => store.recordFundingProgramConceptApproval("user-one", orgOne, {
      candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
      version: 1, snapshotSha256: "a".repeat(64), action: "approved"
    }, "123e4567-e89b-42d3-a456-426614174708"),
    error => error.code === "55000"
  );

  const firstApproval = await store.recordFundingProgramConceptApproval("user-one", orgOne, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174709");
  assert.equal(firstApproval.all_originators_approved, false);
  const firstApprovalReplay = await store.recordFundingProgramConceptApproval("user-one", orgOne, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174709");
  assert.equal(firstApprovalReplay.replayed, true);
  const originatorScopedEvents = await store.withTenant("user-one", orgOne, "read", client =>
    client.query("SELECT organization_id FROM funding_program_concept_approval_events WHERE concept_id = $1", [candidate.id])
  );
  assert.deepEqual(originatorScopedEvents.rows.map(row => row.organization_id), [orgOne]);

  const secondApproval = await store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174710");
  assert.equal(secondApproval.all_originators_approved, true);

  const approvedPage = await store.listFundingProgramConcepts("user-one", orgOne);
  const approvedCandidate = approvedPage.data.find(item => item.id === candidate.id);
  assert.equal(approvedCandidate.readyForPartnerOutreach, true,
    JSON.stringify(approvedCandidate.approvalSummary));
  assert.equal(approvedCandidate.lifecycle_state, "approved");
  assert.equal(approvedCandidate.approvalSummary.approved_originators, 2);
  assert.equal(approvedCandidate.approvalSummary.source_access_valid, true);

  const funderEngagement = await store.createFunderEngagement("user-three", orgThree, {
    candidateOwnerOrganizationId: orgOne, candidateId: candidate.id,
    candidateVersion: candidate.version, candidateSnapshotSha256: candidate.snapshot_sha256
  }, "123e4567-e89b-42d3-a456-426614174780");
  assert.equal(funderEngagement.latest_action, "interest_declared");
  const originatorEngagements = await store.listFunderEngagements("user-one", orgOne);
  assert.ok(originatorEngagements.data.some(item => item.id === funderEngagement.id));
  const indicativeTerms = await store.transitionFunderEngagement(
    "user-three", orgThree, funderEngagement.id, "indicative_terms_issued",
    { note: "Indicative support subject to due diligence and executed agreement." },
    "123e4567-e89b-42d3-a456-426614174781"
  );
  assert.equal(indicativeTerms.latest_action, "indicative_terms_issued");
  const fundingCommitment = await store.createFundingCommitment("user-three", orgThree, {
    engagementId: funderEngagement.id, amount: 100000, currency: "EUR",
    termsSnapshot: { purpose: "Community water resilience delivery", restrictions: ["Approved project scope only"] },
    commitmentReference: "FUND-2027-001"
  }, "123e4567-e89b-42d3-a456-426614174782");
  assert.equal(fundingCommitment.latest_action, "proposed");
  const acceptedCommitment = await store.transitionFundingCommitment(
    "user-one", orgOne, fundingCommitment.id, "accepted", {},
    "123e4567-e89b-42d3-a456-426614174783"
  );
  assert.equal(acceptedCommitment.latest_action, "accepted");
  const agreementHash = createHash("sha256").update("executed-funding-agreement").digest("hex");
  await store.transitionFundingCommitment("user-one", orgOne, fundingCommitment.id, "agreement_confirmed", {
    agreementReference: "AGR-2027-001",
    agreementUrl: "https://agreements.example.org/AGR-2027-001.pdf",
    agreementSha256: agreementHash
  }, "123e4567-e89b-42d3-a456-426614174784");
  const executedCommitment = await store.transitionFundingCommitment("user-three", orgThree, fundingCommitment.id, "agreement_confirmed", {
    agreementReference: "AGR-2027-001",
    agreementUrl: "https://agreements.example.org/AGR-2027-001.pdf",
    agreementSha256: agreementHash
  }, "123e4567-e89b-42d3-a456-426614174785");
  assert.equal(executedCommitment.agreement_confirmations, 2);
  const disbursement = await store.createFundingDisbursement("user-three", orgThree, {
    commitmentId: fundingCommitment.id, installmentNumber: 1, amount: 40000,
    currency: "EUR", scheduledDate: "2027-07-15"
  }, "123e4567-e89b-42d3-a456-426614174786");
  assert.equal(disbursement.latest_action, "scheduled");
  const paidDisbursement = await store.transitionFundingDisbursement("user-three", orgThree, disbursement.id, "paid", {
    paidAt: "2027-07-15T12:00:00.000Z",
    transferReference: "BANK-TRANSFER-2027-001",
    evidenceUrl: "https://evidence.example.org/transfers/BANK-TRANSFER-2027-001.pdf",
    evidenceSha256: createHash("sha256").update("transfer-proof").digest("hex")
  }, "123e4567-e89b-42d3-a456-426614174787");
  assert.equal(paidDisbursement.latest_action, "paid");
  const originatorDisbursements = await store.listFundingDisbursements("user-one", orgOne, fundingCommitment.id);
  assert.equal(originatorDisbursements.data[0].latest_action, "paid");
  await assert.rejects(
    () => store.createFundingDisbursement("user-three", orgThree, {
      commitmentId: fundingCommitment.id, installmentNumber: 2, amount: 70000,
      currency: "EUR", scheduledDate: "2027-08-15"
    }, "123e4567-e89b-42d3-a456-426614174788"),
    error => error.code === "55000" && error.message.includes("funding_disbursement_requires_executed_commitment_and_available_balance")
  );

  const partnerProfile = await store.upsertPartnerProfile("user-two-admin", orgTwo, {
    publicName: "Originator Two Delivery Cooperative",
    legalName: "Originator Two Delivery Cooperative Ltd",
    websiteUrl: "https://originator-two.example.org",
    sectors: ["water"],
    geographies: ["KE"],
    capabilities: ["water treatment", "community delivery"],
    networkVisibility: "discoverable",
    evidence: [{
      title: "Official delivery capability statement",
      sourceUrl: "https://originator-two.example.org/capabilities",
      contentHash: createHash("sha256").update("originator-two-partner-profile").digest("hex"),
      sourceType: "official"
    }]
  });
  assert.equal(partnerProfile.verification_status, "pending_review");
  await admin.query("UPDATE partner_profiles SET verification_status = 'verified' WHERE organization_id = $1", [orgTwo]);
  await store.createPartnerConflictDisclosure("user-one", orgOne, {
    counterpartyOrganizationId: orgTwo,
    conflictType: "prior_contract",
    relationshipDescription: "The previously disclosed prior contract was reviewed and cleared for this candidate engagement.",
    disposition: "cleared",
    validUntil: null
  }, "123e4567-e89b-42d3-a456-426614174739");
  const invitationInput = {
    candidateId: candidate.id,
    partnerOrganizationId: orgTwo,
    scopeSnapshot: {
      workstream: "Community water treatment deployment",
      deliverables: ["Site assessment", "Installation and commissioning", "Local operator training"],
      geography: ["KE"],
      acceptanceCriteria: ["Commissioned sites", "Independent water-quality verification"]
    },
    dueDiligenceSnapshot: { conflictReview: "no_known_conflict", reviewedAt: new Date().toISOString() },
    message: "We invite your organization to review and join this verified community water resilience opportunity.",
    expiresAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
  };
  const partnerInvitation = await store.createOpportunityPartnerInvitation(
    "user-one", orgOne, invitationInput, "123e4567-e89b-42d3-a456-426614174720"
  );
  assert.equal(partnerInvitation.status, "awaiting_partner_response");
  const partnerInvitationReplay = await store.createOpportunityPartnerInvitation(
    "user-one", orgOne, invitationInput, "123e4567-e89b-42d3-a456-426614174720"
  );
  assert.equal(partnerInvitationReplay.replayed, true);
  assert.equal(partnerInvitationReplay.id, partnerInvitation.id);
  await assert.rejects(
    () => store.createOpportunityPartnerInvitation(
      "user-one", orgOne, invitationInput, "123e4567-e89b-42d3-a456-426614174721"
    ),
    error => error.code === "OPPORTUNITY_PARTNER_INVITATION_ALREADY_ACTIVE"
  );
  const partnerInbox = await store.listOpportunityPartnerInvitations("user-two-admin", orgTwo);
  assert.equal(partnerInbox.data.some(item => item.id === partnerInvitation.id), true);
  const restrictedPartnerInbox = await store.listOpportunityPartnerInvitations("user-two", orgTwo);
  assert.equal(restrictedPartnerInbox.data.some(item => item.id === partnerInvitation.id), false);
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-one", orgOne, partnerInvitation.id, "confirmed", {},
      "123e4567-e89b-42d3-a456-426614174728"
    ),
    error => error.code === "55000" && error.message.includes("partner_invitation_not_confirmable")
  );
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-two-admin", orgTwo, partnerInvitation.id, "accepted",
      { responseSnapshot: {} }, "123e4567-e89b-42d3-a456-426614174729"
    ),
    error => error instanceof TypeError
  );
  await store.createPartnerConflictDisclosure("user-two-admin", orgTwo, {
    counterpartyOrganizationId: orgOne,
    conflictType: "financial_interest",
    relationshipDescription: "A declared financial interest requires documented review before this engagement.",
    disposition: "declared",
    validUntil: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
  }, "123e4567-e89b-42d3-a456-426614174733");
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-two-admin", orgTwo, partnerInvitation.id, "accepted",
      { responseSnapshot: { conflictStatus: "no_known_conflict" } },
      "123e4567-e89b-42d3-a456-426614174734"
    ),
    error => error.code === "55000" && error.message.includes("partner_invitation_recipient_conflict_review_required")
  );
  await store.createPartnerConflictDisclosure("user-two-admin", orgTwo, {
    counterpartyOrganizationId: orgOne,
    conflictType: "financial_interest",
    relationshipDescription: "The declared financial interest is cleared after independent review and no longer affects this engagement.",
    disposition: "cleared",
    validUntil: null
  }, "123e4567-e89b-42d3-a456-426614174735");
  const partnerAcceptance = await store.transitionOpportunityPartnerInvitation(
    "user-two-admin", orgTwo, partnerInvitation.id, "accepted",
    { responseSnapshot: { conflictStatus: "no_known_conflict" } },
    "123e4567-e89b-42d3-a456-426614174722"
  );
  assert.equal(partnerAcceptance.action, "accepted");
  const ownerConfirmation = await store.transitionOpportunityPartnerInvitation(
    "user-one", orgOne, partnerInvitation.id, "confirmed", {},
    "123e4567-e89b-42d3-a456-426614174723"
  );
  assert.equal(ownerConfirmation.action, "confirmed");
  const confirmedInvitations = await store.listOpportunityPartnerInvitations("user-one", orgOne);
  assert.equal(confirmedInvitations.data.find(item => item.id === partnerInvitation.id).status, "confirmed");

  const initialScopeProposal = await store.createOpportunityPartnerScopeProposal(
    "user-one", orgOne, partnerInvitation.id, {
      scopeSnapshot: {
        ...invitationInput.scopeSnapshot,
        deliverables: ["Site assessment", "Installation and commissioning", "Operator training"],
        acceptanceCriteria: ["Commissioned sites", "Independent quality verification"],
        serviceWindowMonths: 18
      },
      rationale: "The originating institutions propose a measurable service scope with a defined operating period.",
      expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
    }, "123e4567-e89b-42d3-a456-426614174750"
  );
  assert.equal(initialScopeProposal.proposal_version, 1);
  assert.equal(initialScopeProposal.latest_action, "submitted");
  const scopeInbox = await store.listOpportunityPartnerScopeProposals("user-two-admin", orgTwo, partnerInvitation.id);
  assert.equal(scopeInbox.data.length, 1);
  await assert.rejects(
    () => store.listOpportunityPartnerScopeProposals("user-two", orgTwo, partnerInvitation.id),
    error => error.code === "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND"
  );
  const scopeCounter = await store.transitionOpportunityPartnerScopeProposal(
    "user-two-admin", orgTwo, initialScopeProposal.id, "countered",
    { reason: "We require a longer operator handover and a clearer maintenance service-level commitment." },
    "123e4567-e89b-42d3-a456-426614174751"
  );
  assert.equal(scopeCounter.latest_action, "countered");
  const counterScopeProposal = await store.createOpportunityPartnerScopeProposal(
    "user-two-admin", orgTwo, partnerInvitation.id, {
      scopeSnapshot: {
        ...initialScopeProposal.scope_snapshot,
        deliverables: [
          "Site assessment", "Installation and commissioning",
          "Local operator training", "Twelve-month maintenance and handover support"
        ],
        serviceWindowMonths: 24,
        serviceLevel: { criticalResponseHours: 24, routineResponseBusinessDays: 3 }
      },
      rationale: "The delivery partner counters with explicit maintenance coverage and measurable response times.",
      expiresAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString()
    }, "123e4567-e89b-42d3-a456-426614174752"
  );
  assert.equal(counterScopeProposal.proposal_version, 2);
  assert.equal(counterScopeProposal.latest_action, "submitted");
  await assert.rejects(
    () => store.transitionOpportunityPartnerScopeProposal(
      "user-two-admin", orgTwo, counterScopeProposal.id, "accepted",
      { responseSnapshot: { conflictStatus: "no_known_conflict" } },
      "123e4567-e89b-42d3-a456-426614174753"
    ),
    error => error.code === "55000" && error.message.includes("partner_scope_response_invalid")
  );
  await assert.rejects(
    () => store.createOpportunityPartnerScopeProposal(
      "user-one", orgOne, partnerInvitation.id, {
        scopeSnapshot: initialScopeProposal.scope_snapshot,
        rationale: "The original party cannot submit consecutive proposals without a counter-event.",
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString()
      }, "123e4567-e89b-42d3-a456-426614174754"
    ),
    error => error.code === "PARTNER_SCOPE_PRECONDITION_CONFLICT"
      && error.message.includes("partner_scope_counterproposal_required")
  );
  const scopeAcceptance = await store.transitionOpportunityPartnerScopeProposal(
    "user-one", orgOne, counterScopeProposal.id, "accepted",
    { responseSnapshot: { conflictStatus: "no_known_conflict" } },
    "123e4567-e89b-42d3-a456-426614174755"
  );
  assert.equal(scopeAcceptance.latest_action, "accepted");

  const scopeAgreement = await store.createOpportunityPartnerScopeAgreement(
    "user-one", orgOne,
    { invitationId: partnerInvitation.id, proposalId: counterScopeProposal.id },
    "123e4567-e89b-42d3-a456-426614174760"
  );
  assert.equal(scopeAgreement.accepted_proposal_version, 2);
  assert.equal(scopeAgreement.approved_parties, 0);
  await assert.rejects(
    () => store.transitionOpportunityPartnerScopeAgreement(
      "user-two-admin", orgTwo, scopeAgreement.id, "partner_approved", {},
      "123e4567-e89b-42d3-a456-426614174761"
    ),
    error => error.code === "55000" && error.message.includes("coalition_agreement_partner_approval_order_invalid")
  );
  const originatorAgreementApproval = await store.transitionOpportunityPartnerScopeAgreement(
    "user-one", orgOne, scopeAgreement.id, "originator_approved", {},
    "123e4567-e89b-42d3-a456-426614174762"
  );
  assert.equal(originatorAgreementApproval.approved_parties, 1);
  const partnerAgreementApproval = await store.transitionOpportunityPartnerScopeAgreement(
    "user-two-admin", orgTwo, scopeAgreement.id, "partner_approved", {},
    "123e4567-e89b-42d3-a456-426614174763"
  );
  assert.equal(partnerAgreementApproval.approved_parties, 2);
  const executionWorkspaces = await store.listCoalitionExecutionWorkspaces("user-one", orgOne);
  const executionWorkspace = executionWorkspaces.data.find(item => item.agreement_id === scopeAgreement.id);
  assert.ok(executionWorkspace);
  assert.equal(executionWorkspace.status, "active");
  assert.deepEqual(executionWorkspace.scope_snapshot, scopeAgreement.scope_snapshot);

  const milestone = await store.createCoalitionExecutionMilestone(
    "user-one", orgOne, executionWorkspace.id, {
      title: "Commission the first clean-water delivery site",
      description: "Complete commissioning, safety checks, service handover, and operator training at the first delivery site.",
      responsibleOrganizationId: orgTwo,
      targetDate: "2027-06-30",
      acceptanceCriteria: [
        "Commissioning certificate signed",
        "Water quality verification independently reviewed",
        "Local operators complete documented training"
      ]
    }, "123e4567-e89b-42d3-a456-426614174764"
  );
  assert.equal(milestone.status, "planned");
  await assert.rejects(
    () => store.transitionCoalitionExecutionMilestone(
      "user-one", orgOne, milestone.id, "started", {},
      "123e4567-e89b-42d3-a456-426614174765"
    ),
    error => error.code === "42501" || error.code === "55000"
  );
  const milestoneStarted = await store.transitionCoalitionExecutionMilestone(
    "user-two-admin", orgTwo, milestone.id, "started", {},
    "123e4567-e89b-42d3-a456-426614174766"
  );
  assert.equal(milestoneStarted.latest_action, "started");
  const evidence = await store.submitCoalitionExecutionEvidence(
    "user-two-admin", orgTwo, executionWorkspace.id, {
      milestoneId: milestone.id,
      evidenceType: "deliverable",
      title: "First-site commissioning dossier",
      description: "Commissioning record, inspection results, signed handover checklist and operator training attendance.",
      sourceUrl: "https://evidence.example.org/coalitions/first-site-commissioning.pdf",
      contentSha256: "a".repeat(64),
      metricSnapshot: { installedUnits: 1, trainedOperators: 4 }
    }, "123e4567-e89b-42d3-a456-426614174767"
  );
  assert.equal(evidence.review_status, "pending");
  const acceptedEvidence = await store.reviewCoalitionExecutionEvidence(
    "user-one", orgOne, evidence.id, "accepted",
    "The submitted commissioning dossier and hash were reviewed against the agreed milestone acceptance criteria.",
    "123e4567-e89b-42d3-a456-426614174768"
  );
  assert.equal(acceptedEvidence.decision, "accepted");
  const outcome = await store.reportCoalitionExecutionOutcome(
    "user-two-admin", orgTwo, executionWorkspace.id, evidence.id, {
      metricCode: "TRAINED_OPERATORS",
      metricName: "Operators completing practical training",
      value: 4, unit: "people", baselineValue: 0, targetValue: 4,
      measurementMethod: "Attendance register and practical competency checklist reviewed by the originating institution.",
      measurementPeriodStart: "2027-06-01", measurementPeriodEnd: "2027-06-30"
    }, "123e4567-e89b-42d3-a456-426614174769"
  );
  assert.equal(outcome.verification_status, "reported");
  const executionAudit = await store.listAuditEvents("user-one", orgOne, { limit: 100 });
  assert.ok(executionAudit.some(event => event.action === "opportunity_partner_scope.agreement_created"));
  const partnerExecutionAudit = await store.listAuditEvents("user-two-admin", orgTwo, { limit: 100 });
  assert.ok(partnerExecutionAudit.some(event => event.action === "coalition_execution.workspace_created"));
  assert.ok(executionAudit.some(event => event.action === "coalition_execution.milestone_created"));
  assert.ok(executionAudit.some(event => event.action === "coalition_execution.evidence_accepted"));
  assert.ok(!executionAudit.some(event => event.action.includes("disbursed")));
  await assert.rejects(
    () => runtime.query("UPDATE coalition_execution_milestones SET status = 'accepted' WHERE id = $1", [milestone.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM coalition_execution_evidence"),
    /permission denied/
  );
  const finalScopeHistory = await store.listOpportunityPartnerScopeProposals("user-one", orgOne, partnerInvitation.id);
  assert.deepEqual(finalScopeHistory.data.map(proposal => proposal.proposal_version), [1, 2]);
  assert.deepEqual(finalScopeHistory.data.map(proposal => proposal.latest_action), ["countered", "accepted"]);
  await assert.rejects(
    () => runtime.query("UPDATE opportunity_partner_scope_proposals SET rationale = 'tampered' WHERE id = $1", [initialScopeProposal.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM opportunity_partner_scope_proposal_events"),
    /permission denied/
  );
  assert.equal(confirmedInvitations.data.find(item => item.id === partnerInvitation.id).status, "confirmed");

  let pendingRevalidationInvitation = await store.createOpportunityPartnerInvitation(
    "user-one", orgOne, invitationInput, "123e4567-e89b-42d3-a456-426614174724"
  );
  await store.createPartnerConflictDisclosure("user-one", orgOne, {
    counterpartyOrganizationId: orgTwo,
    conflictType: "prior_contract",
    relationshipDescription: "A prior contract creates a potential conflict requiring formal mitigation review.",
    disposition: "declared",
    validUntil: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString()
  }, "123e4567-e89b-42d3-a456-426614174736");
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-two-admin", orgTwo, pendingRevalidationInvitation.id, "accepted",
      { responseSnapshot: { conflictStatus: "no_known_conflict" } },
      "123e4567-e89b-42d3-a456-426614174737"
    ),
    error => error.code === "55000" && error.message.includes("partner_invitation_originator_conflict_review_required")
  );
  await store.createPartnerConflictDisclosure("user-one", orgOne, {
    counterpartyOrganizationId: orgTwo,
    conflictType: "prior_contract",
    relationshipDescription: "The prior contract has been independently reviewed and the potential conflict is cleared.",
    disposition: "cleared",
    validUntil: null
  }, "123e4567-e89b-42d3-a456-426614174738");
  const changedPartnerProfile = await store.upsertPartnerProfile("user-two-admin", orgTwo, {
    publicName: "Originator Two Delivery Cooperative",
    legalName: "Originator Two Delivery Cooperative Ltd",
    websiteUrl: "https://originator-two.example.org",
    sectors: ["water"],
    geographies: ["KE"],
    capabilities: ["water treatment", "community delivery", "field maintenance"],
    networkVisibility: "discoverable",
    evidence: [{
      title: "Updated official delivery capability statement",
      sourceUrl: "https://originator-two.example.org/capabilities",
      contentHash: createHash("sha256").update("originator-two-partner-profile-v2").digest("hex"),
      sourceType: "official"
    }]
  });
  assert.equal(changedPartnerProfile.verification_status, "pending_review");
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-two-admin", orgTwo, pendingRevalidationInvitation.id, "accepted",
      { responseSnapshot: { conflictStatus: "no_known_conflict" } },
      "123e4567-e89b-42d3-a456-426614174730"
    ),
    error => error.code === "55000" && error.message.includes("partner_invitation_partner_profile_stale")
  );
  await store.transitionOpportunityPartnerInvitation(
    "user-one", orgOne, pendingRevalidationInvitation.id, "withdrawn",
    { reason: "Partner profile changed and requires a fresh invitation snapshot." },
    "123e4567-e89b-42d3-a456-426614174731"
  );
  await admin.query("UPDATE partner_profiles SET verification_status = 'verified' WHERE organization_id = $1", [orgTwo]);
  pendingRevalidationInvitation = await store.createOpportunityPartnerInvitation(
    "user-one", orgOne, invitationInput, "123e4567-e89b-42d3-a456-426614174732"
  );
  await store.revokeNeedSharingConsent(
    "user-two-admin", orgTwo, partnerNeed.id, "consortium",
    "123e4567-e89b-42d3-a456-426614174712"
  );
  const consentRevokedPage = await store.listFundingProgramConcepts("user-one", orgOne);
  const consentRevokedCandidate = consentRevokedPage.data.find(item => item.id === candidate.id);
  assert.equal(consentRevokedCandidate.readyForPartnerOutreach, false);
  assert.equal(consentRevokedCandidate.approvalSummary.source_access_valid, false);
  await assert.rejects(
    () => store.transitionOpportunityPartnerInvitation(
      "user-two-admin", orgTwo, pendingRevalidationInvitation.id, "accepted",
      { responseSnapshot: { conflictStatus: "no_known_conflict" } },
      "123e4567-e89b-42d3-a456-426614174725"
    ),
    error => error.code === "55000" && error.message.includes("partner_invitation_candidate_source_access_stale")
  );

  const approvalRevokedWithoutSourceAccess = await store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "revoked"
  }, "123e4567-e89b-42d3-a456-426614174716");
  assert.equal(approvalRevokedWithoutSourceAccess.all_originators_approved, false);
  await assert.rejects(
    () => store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
      candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
      version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
    }, "123e4567-e89b-42d3-a456-426614174717"),
    error => error.code === "55000"
  );

  const renewedConsent = await store.grantNeedSharingConsent("user-two-admin", orgTwo, partnerNeed.id, {
    sharingScope: "consortium",
    purpose: "Renew access for the approved opportunity candidate and its source evidence.",
    expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
    audienceOrganizationIds: [orgOne]
  }, "123e4567-e89b-42d3-a456-426614174713");
  const renewedInvitation = await store.inviteNeedConsortiumPartner(
    "user-two-admin", orgTwo, partnerNeed.id, renewedConsent.id, orgOne,
    "123e4567-e89b-42d3-a456-426614174714"
  );
  await store.respondToNeedConsortiumInvitation(
    "user-one", orgOne, renewedInvitation.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174715"
  );
  const consentRestoredPage = await store.listFundingProgramConcepts("user-one", orgOne);
  const consentRestoredCandidate = consentRestoredPage.data.find(item => item.id === candidate.id);
  assert.equal(consentRestoredCandidate.readyForPartnerOutreach, false);
  assert.equal(consentRestoredCandidate.approvalSummary.source_access_valid, true);
  const approvalRestored = await store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174718");
  assert.equal(approvalRestored.all_originators_approved, true);
  const revalidatedAcceptance = await store.transitionOpportunityPartnerInvitation(
    "user-two-admin", orgTwo, pendingRevalidationInvitation.id, "accepted",
    { responseSnapshot: { conflictStatus: "no_known_conflict" } },
    "123e4567-e89b-42d3-a456-426614174726"
  );
  assert.equal(revalidatedAcceptance.action, "accepted");
  const revalidatedConfirmation = await store.transitionOpportunityPartnerInvitation(
    "user-one", orgOne, pendingRevalidationInvitation.id, "confirmed", {},
    "123e4567-e89b-42d3-a456-426614174727"
  );
  assert.equal(revalidatedConfirmation.action, "confirmed");

  const revoked = await store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 1, snapshotSha256: candidate.snapshot_sha256, action: "revoked"
  }, "123e4567-e89b-42d3-a456-426614174719");
  assert.equal(revoked.all_originators_approved, false);

  const revokedPage = await store.listFundingProgramConcepts("user-one", orgOne);
  const revokedCandidate = revokedPage.data.find(item => item.id === candidate.id);
  assert.equal(revokedCandidate.readyForPartnerOutreach, false);
  assert.equal(revokedCandidate.lifecycle_state, "awaiting_consent");
  assert.equal(revokedCandidate.approvalSummary.pending_originators, 1);

  await assert.rejects(
    () => runtime.query("UPDATE funding_program_concept_approval_events SET action = 'approved'"),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM funding_program_concept_revisions"),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("UPDATE funding_program_concepts SET lifecycle_state = 'approved' WHERE id = $1", [candidate.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("INSERT INTO funding_program_concept_approval_events DEFAULT VALUES"),
    /permission denied/
  );
  const governor = await admin.query(
    "SELECT rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = 'opengrant_concept_governor'"
  );
  assert.equal(governor.rows[0].rolcanlogin, false);
  assert.equal(governor.rows[0].rolbypassrls, true);
  const audit = await store.listAuditEvents("user-one", orgOne, { limit: 100 });
  assert.ok(audit.some(event => event.action === "opportunity_candidate.created"));
  assert.ok(audit.some(event => event.action === "opportunity_candidate.originator_approved"));

  const revisedConcept = {
    ...candidateInput.concept,
    deliveryModel: "A phased, independently evidenced delivery coalition with measurable milestones."
  };
  const revised = await store.reviseFundingProgramConcept("user-one", orgOne, candidate.id, {
    expectedVersion: 1,
    title: "Regional clean water resilience and delivery coalition",
    concept: revisedConcept
  }, "123e4567-e89b-42d3-a456-426614174740");
  assert.equal(revised.version, 2);
  assert.equal(revised.lifecycle_state, "awaiting_consent");
  assert.equal(revised.readyForPartnerOutreach, false);
  assert.equal(revised.approvalSummary.approved_originators, 0);
  assert.equal(revised.approvalSummary.pending_originators, 2);
  assert.notEqual(revised.snapshot_sha256, candidate.snapshot_sha256);

  const revisionReplay = await store.reviseFundingProgramConcept("user-one", orgOne, candidate.id, {
    expectedVersion: 1,
    title: "Regional clean water resilience and delivery coalition",
    concept: revisedConcept
  }, "123e4567-e89b-42d3-a456-426614174740");
  assert.equal(revisionReplay.replayed, true);
  assert.equal(revisionReplay.revisionId, revised.revisionId);
  await assert.rejects(
    () => store.reviseFundingProgramConcept("user-one", orgOne, candidate.id, {
      expectedVersion: 1,
      title: "Stale candidate revision must not overwrite newer work",
      concept: revisedConcept
    }, "123e4567-e89b-42d3-a456-426614174741"),
    error => error.code === "40001" && error.message.includes("candidate_revision_stale_expected_version")
  );
  await assert.rejects(
    () => store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
      candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
      version: 1, snapshotSha256: candidate.snapshot_sha256, action: "approved"
    }, "123e4567-e89b-42d3-a456-426614174742"),
    error => error.code === "55000"
  );
  const versionTwoOwnerApproval = await store.recordFundingProgramConceptApproval("user-one", orgOne, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 2, snapshotSha256: revised.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174743");
  assert.equal(versionTwoOwnerApproval.all_originators_approved, false);
  const versionTwoPartnerApproval = await store.recordFundingProgramConceptApproval("user-two-admin", orgTwo, {
    candidateOwnerOrganizationId: orgOne, conceptId: candidate.id,
    version: 2, snapshotSha256: revised.snapshot_sha256, action: "approved"
  }, "123e4567-e89b-42d3-a456-426614174744");
  assert.equal(versionTwoPartnerApproval.all_originators_approved, true);

  const thirdNeed = await createVerifiedNeed("user-three", orgThree, "Originator Three", "03");
  const thirdNeedConsent = await store.grantNeedSharingConsent("user-three", orgThree, thirdNeed.id, {
    sharingScope: "consortium",
    purpose: "Allow the lead organization to review this verified source need for a governed candidate amendment.",
    expiresAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
    audienceOrganizationIds: [orgOne]
  }, "123e4567-e89b-42d3-a456-426614174745");
  const thirdNeedInvitation = await store.inviteNeedConsortiumPartner(
    "user-three", orgThree, thirdNeed.id, thirdNeedConsent.id, orgOne,
    "123e4567-e89b-42d3-a456-426614174746"
  );
  await store.respondToNeedConsortiumInvitation(
    "user-one", orgOne, thirdNeedInvitation.invitation_id, "accepted",
    "123e4567-e89b-42d3-a456-426614174747"
  );

  const amendmentInput = {
    expectedVersion: 2,
    baseSnapshotSha256: revised.snapshot_sha256,
    sourceNeedIds: [ownNeed.id, thirdNeed.id],
    reason: "Replace the original partner source with a newly verified need from another participating organization."
  };
  const amendment = await store.createFundingProgramConceptSourceAmendment(
    "user-one", orgOne, candidate.id, amendmentInput,
    "123e4567-e89b-42d3-a456-426614174748"
  );
  assert.equal(amendment.status, "pending");
  assert.deepEqual(amendment.sourceOrganizationIds, [orgOne, orgThree]);
  assert.equal(amendment.approvalSummary.totalApprovers, 2);
  const originatorAmendments = await store.listFundingProgramConceptSourceAmendments("user-three", orgThree, candidate.id);
  assert.equal(originatorAmendments.data.length, 1);
  assert.equal(originatorAmendments.data[0].id, amendment.id);
  assert.equal(originatorAmendments.data[0].approvalSummary, null);
  const unrelatedAmendments = await store.listFundingProgramConceptSourceAmendments("user-four", orgFour, candidate.id);
  assert.equal(unrelatedAmendments.data.length, 0);
  const ownerAmendmentsBeforeDecision = await store.listFundingProgramConceptSourceAmendments("user-one", orgOne, candidate.id);
  assert.equal(ownerAmendmentsBeforeDecision.data[0].approvalSummary.pendingApprovers, 2);
  const amendmentReplay = await store.createFundingProgramConceptSourceAmendment(
    "user-one", orgOne, candidate.id, amendmentInput,
    "123e4567-e89b-42d3-a456-426614174748"
  );
  assert.equal(amendmentReplay.replayed, true);
  assert.equal(amendmentReplay.id, amendment.id);

  const beforeUnanimity = await store.withTenant("user-one", orgOne, "read", client =>
    client.query("SELECT source_need_ids, version FROM funding_program_concepts WHERE organization_id = $1 AND id = $2", [orgOne, candidate.id])
  );
  assert.equal(beforeUnanimity.rows[0].version, 2);
  assert.deepEqual(beforeUnanimity.rows[0].source_need_ids, [ownNeed.id, partnerNeed.id].sort());

  const amendmentOwnerApproval = await store.recordFundingProgramConceptSourceAmendmentDecision(
    "user-one", orgOne, candidate.id, amendment.id,
    { snapshotSha256: amendment.snapshotSha256, action: "approved" },
    "123e4567-e89b-42d3-a456-426614174749"
  );
  assert.equal(amendmentOwnerApproval.amendment_status, "pending");
  assert.equal(amendmentOwnerApproval.all_approvers_approved, false);
  const ownerAmendmentsAfterPartial = await store.listFundingProgramConceptSourceAmendments("user-one", orgOne, candidate.id);
  assert.equal(ownerAmendmentsAfterPartial.data[0].approvalSummary.approvedApprovers, 1);
  assert.equal(ownerAmendmentsAfterPartial.data[0].approvalSummary.pendingApprovers, 1);
  const stillUnchanged = await store.withTenant("user-one", orgOne, "read", client =>
    client.query("SELECT source_need_ids, version FROM funding_program_concepts WHERE organization_id = $1 AND id = $2", [orgOne, candidate.id])
  );
  assert.equal(stillUnchanged.rows[0].version, 2);
  assert.deepEqual(stillUnchanged.rows[0].source_need_ids, [ownNeed.id, partnerNeed.id].sort());

  const amendmentPartnerApproval = await store.recordFundingProgramConceptSourceAmendmentDecision(
    "user-three", orgThree, candidate.id, amendment.id,
    { snapshotSha256: amendment.snapshotSha256, action: "approved" },
    "123e4567-e89b-42d3-a456-426614174750"
  );
  assert.equal(amendmentPartnerApproval.amendment_status, "approved");
  assert.equal(amendmentPartnerApproval.all_approvers_approved, true);
  assert.equal(amendmentPartnerApproval.revision_version, 3);
  assert.match(amendmentPartnerApproval.revision_snapshot_sha256, /^[a-f0-9]{64}$/);

  const amendedPage = await store.listFundingProgramConcepts("user-one", orgOne);
  const amendedCandidate = amendedPage.data.find(item => item.id === candidate.id);
  assert.equal(amendedCandidate.version, 3);
  assert.equal(amendedCandidate.lifecycle_state, "awaiting_consent");
  assert.deepEqual(amendedCandidate.source_need_ids, [ownNeed.id, thirdNeed.id].sort());
  assert.equal(amendedCandidate.approvalSummary.total_originators, 2);
  assert.equal(amendedCandidate.approvalSummary.approved_originators, 0);
  assert.equal(amendedCandidate.approvalSummary.pending_originators, 2);
  assert.equal(amendedCandidate.approvalSummary.source_access_valid, true);
  const ownerAmendmentsAfterUnanimity = await store.listFundingProgramConceptSourceAmendments("user-one", orgOne, candidate.id);
  assert.equal(ownerAmendmentsAfterUnanimity.data[0].approvalSummary.unanimous, true);
  const replacedOriginators = await store.withTenant("user-one", orgOne, "read", client =>
    client.query("SELECT originator_organization_id FROM funding_program_concept_originators WHERE candidate_owner_organization_id = $1 AND concept_id = $2 ORDER BY originator_organization_id", [orgOne, candidate.id])
  );
  assert.deepEqual(replacedOriginators.rows.map(row => row.originator_organization_id), [orgOne, orgThree]);

  const consentSensitiveAmendment = await store.createFundingProgramConceptSourceAmendment(
    "user-one", orgOne, candidate.id, {
      expectedVersion: 3,
      baseSnapshotSha256: amendmentPartnerApproval.revision_snapshot_sha256,
      sourceNeedIds: [ownNeed.id, partnerNeed.id],
      reason: "Restore the previous partner source after a separate review of current access authorization."
    }, "123e4567-e89b-42d3-a456-426614174751"
  );
  const consentSensitiveOwnerApproval = await store.recordFundingProgramConceptSourceAmendmentDecision(
    "user-one", orgOne, candidate.id, consentSensitiveAmendment.id,
    { snapshotSha256: consentSensitiveAmendment.snapshotSha256, action: "approved" },
    "123e4567-e89b-42d3-a456-426614174752"
  );
  assert.equal(consentSensitiveOwnerApproval.amendment_status, "pending");
  await store.revokeNeedSharingConsent(
    "user-two-admin", orgTwo, partnerNeed.id, "consortium",
    "123e4567-e89b-42d3-a456-426614174753"
  );
  const revokedConsentDecision = await store.recordFundingProgramConceptSourceAmendmentDecision(
    "user-two-admin", orgTwo, candidate.id, consentSensitiveAmendment.id,
    { snapshotSha256: consentSensitiveAmendment.snapshotSha256, action: "approved" },
    "123e4567-e89b-42d3-a456-426614174754"
  );
  assert.equal(revokedConsentDecision.amendment_status, "superseded");
  const afterRevocation = await store.listFundingProgramConcepts("user-one", orgOne);
  const unchangedAfterRevocation = afterRevocation.data.find(item => item.id === candidate.id);
  assert.equal(unchangedAfterRevocation.version, 3);
  assert.deepEqual(unchangedAfterRevocation.source_need_ids, [ownNeed.id, thirdNeed.id].sort());

  await assert.rejects(
    () => store.createFundingProgramConceptSourceAmendment("user-one", orgOne, candidate.id, {
      expectedVersion: 2,
      baseSnapshotSha256: revised.snapshot_sha256,
      sourceNeedIds: [ownNeed.id, partnerNeed.id],
      reason: "This stale base version must not overwrite the newly amended candidate source set."
    }, "123e4567-e89b-42d3-a456-426614174755"),
    error => error.code === "40001" && error.message.includes("candidate_source_amendment_stale_base_version")
  );

  const revisions = await admin.query(
    `SELECT version, snapshot_sha256 FROM funding_program_concept_revisions
      WHERE organization_id = $1 AND concept_id = $2 ORDER BY version`,
    [orgOne, candidate.id]
  );
  assert.deepEqual(revisions.rows.map(row => row.version), [1, 2, 3]);
  assert.equal(revisions.rows[0].snapshot_sha256, candidate.snapshot_sha256);
  assert.equal(revisions.rows[2].snapshot_sha256, amendmentPartnerApproval.revision_snapshot_sha256);
  const revisedAudit = await store.listAuditEvents("user-one", orgOne, { limit: 100 });
  assert.ok(revisedAudit.some(event => event.action === "opportunity_candidate.revised"));
  assert.ok(revisedAudit.some(event => event.action === "opportunity_candidate.source_amendment.proposed"));
  const supersessionAudit = await store.listAuditEvents("user-two-admin", orgTwo, { limit: 100 });
  assert.ok(supersessionAudit.some(event => event.action === "opportunity_candidate.source_amendment.superseded"));
});
test("independent evaluator ledgers enforce RLS, append-only access, and runtime grants", { skip: !enabled }, async () => {
  const tables = await runtime.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN ('coalition_execution_evaluator_authorization_events',
                         'coalition_execution_independent_verifications')
     ORDER BY c.relname
  `);
  assert.equal(tables.rows.length, 2);
  for (const table of tables.rows) {
    assert.equal(table.relrowsecurity, true, `${table.relname} must enable RLS`);
    assert.equal(table.relforcerowsecurity, true, `${table.relname} must force RLS`);
  }
  const privileges = await runtime.query(`
    SELECT
      has_table_privilege(current_user, 'coalition_execution_evaluator_authorization_events', 'SELECT') AS auth_read,
      has_table_privilege(current_user, 'coalition_execution_evaluator_authorization_events', 'INSERT') AS auth_insert,
      has_table_privilege(current_user, 'coalition_execution_independent_verifications', 'SELECT') AS verification_read,
      has_table_privilege(current_user, 'coalition_execution_independent_verifications', 'INSERT') AS verification_insert
  `);
  assert.deepEqual(privileges.rows[0], {
    auth_read: true, auth_insert: true, verification_read: true, verification_insert: true
  });
  const policies = await runtime.query(`
    SELECT count(*)::int AS count FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename IN ('coalition_execution_evaluator_authorization_events',
                         'coalition_execution_independent_verifications')
  `);
  assert.ok(policies.rows[0].count >= 4);
});


test("delivery matching uses only verified profiles and explicitly shared active capacity", { skip: !enabled }, async () => {
  const needInput = validateNeedSubmission({
    title: "Rural water treatment capacity",
    problemStatement: "Remote communities need deployable water treatment and distribution teams to restore safe water access during seasonal service interruptions.",
    category: "water",
    geographies: ["KE"],
    requestedCapabilities: ["water treatment", "rural distribution"],
    urgency: 3,
    beneficiaryEstimate: 1200,
    budget: null,
    sharingScope: "private",
    evidence: [{
      sourceUrl: "https://evidence.example.org/rural-water-capacity",
      contentHash: createHash("sha256").update("rural-water-capacity-evidence").digest("hex"),
      sourceType: "official",
      reviewStatus: "verified"
    }]
  });
  assert.equal(needInput.ok, true);
  const createdNeed = await store.createUnfundedNeed(
    "user-one", orgOne, needInput.value, "123e4567-e89b-42d3-a456-426614174931"
  );
  const needQueue = await listNeedEvidenceReviewQueue(reviewerPool, { limit: 100 });
  assert.ok(needQueue.data.some(item => item.id === createdNeed.evidence[0].id));
  await decideNeedEvidence(reviewerPool, {
    evidenceId: createdNeed.evidence[0].id,
    reviewer: "curator-one",
    decision: "verified",
    note: "Official source evidence and content hash independently checked.",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174932"
  });

  const partnerEvidence = [{
    title: "Verified water treatment and delivery capability evidence",
    sourceUrl: "https://partners.example.org/water-delivery-capacity",
    contentHash: createHash("sha256").update("verified-water-delivery-partner").digest("hex"),
    sourceType: "official"
  }];
  await store.upsertPartnerProfile("user-three", orgThree, {
    publicName: "Regional Water Delivery Cooperative",
    legalName: "Regional Water Delivery Cooperative Ltd",
    websiteUrl: "https://partners.example.org",
    sectors: ["water", "water and sanitation"],
    geographies: ["KE"],
    capabilities: ["water treatment", "rural distribution"],
    networkVisibility: "discoverable",
    evidence: partnerEvidence
  }, "123e4567-e89b-42d3-a456-426614174937");
  const partnerQueue = await listPartnerProfileReviewQueue(reviewerPool, { limit: 100 });
  const partnerReview = partnerQueue.data.find(row => row.organization_id === orgThree);
  assert.ok(partnerReview);
  const partnerVerification = await decidePartnerProfileReview(reviewerPool, {
    organizationId: orgThree,
    reviewer: "curator-subject-1",
    decision: "verified",
    note: "Official capability and organizational evidence reviewed.",
    expectedProfileFingerprint: partnerReview.profileFingerprint,
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174933"
  });
  assert.equal(partnerVerification.verificationStatus, "verified");

  const sharedCapacity = await store.declarePartnerCapacity("user-three", orgThree, {
    capability: "water treatment",
    sector: "water",
    geography: "KE",
    capacityQuantity: 4,
    capacityUnit: "deployment teams",
    windowStart: new Date(Date.now() - 60_000).toISOString(),
    windowEnd: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    shareWithNetwork: true
  }, "123e4567-e89b-42d3-a456-426614174934");
  const privateCapacity = await store.declarePartnerCapacity("user-four", orgFour, {
    capability: "water treatment",
    sector: "water",
    geography: "KE",
    capacityQuantity: 10,
    capacityUnit: "deployment teams",
    windowStart: new Date(Date.now() - 60_000).toISOString(),
    windowEnd: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    shareWithNetwork: false
  }, "123e4567-e89b-42d3-a456-426614174935");
  assert.equal(privateCapacity.share_with_network, false);

  const matches = await store.matchDeliveryPartnersForNeed("user-one", orgOne, createdNeed.id, { limit: 10 });
  assert.equal(matches.algorithmVersion, "delivery-fit-v1");
  assert.equal(matches.matchCount, 1);
  assert.equal(matches.matches[0].organizationId, orgThree);
  assert.equal(matches.matches[0].matchScore, 88.75);
  assert.equal(matches.matches[0].availabilityStatus, "available_now");
  assert.deepEqual(matches.matches[0].matchedCapabilities, ["rural distribution", "water treatment"]);
  assert.equal(matches.readiness.verifiedEvidenceCount, 1);
  assert.equal(matches.networkScope, "verified_discoverable_profiles_with_explicitly_shared_active_capacity");

  await store.withdrawPartnerCapacity(
    "user-three", orgThree, sharedCapacity.declaration_id,
    "Capacity window withdrawn for the current deployment cycle.",
    "123e4567-e89b-42d3-a456-426614174936"
  );
  const afterWithdrawal = await store.matchDeliveryPartnersForNeed("user-one", orgOne, createdNeed.id, { limit: 10 });
  assert.equal(afterWithdrawal.matchCount, 0);
  assert.equal(privateCapacity.share_with_network, false);
});


test("bilateral capacity reservations enforce shared supply, overbooking locks, RLS and append-only lifecycle", { skip: !enabled }, async () => {
  const now = Date.now();
  const declaration = await store.declarePartnerCapacity("user-three", orgThree, {
    capability: "water treatment",
    sector: "water",
    geography: "KE",
    capacityQuantity: 10,
    capacityUnit: "engineers",
    windowStart: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    windowEnd: new Date(now + 40 * 24 * 60 * 60 * 1000).toISOString(),
    shareWithNetwork: true
  }, "123e4567-e89b-42d3-a456-426614174150", "123e4567-e89b-42d3-a456-426614174160");

  const requestInput = {
    declarationId: declaration.declaration_id,
    providerOrganizationId: orgThree,
    quantity: 6,
    capacityUnit: "engineers",
    windowStart: new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString(),
    windowEnd: new Date(now + 12 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(now + 48 * 60 * 60 * 1000).toISOString()
  };
  const requestKey = "123e4567-e89b-42d3-a456-426614174151";
  const requested = await store.createPartnerCapacityReservation(
    "user-two-admin", orgTwo, requestInput, requestKey, "123e4567-e89b-42d3-a456-426614174161"
  );
  assert.equal(requested.latest_action, "requested");
  assert.equal(requested.provider_organization_id, orgThree);
  const replay = await store.createPartnerCapacityReservation(
    "user-two-admin", orgTwo, requestInput, requestKey, "123e4567-e89b-42d3-a456-426614174162"
  );
  assert.equal(replay.id, requested.id);
  assert.equal(replay.replayed, true);

  await assert.rejects(
    () => store.createPartnerCapacityReservation("user-four", orgFour,
      { ...requestInput, declarationId: "123e4567-e89b-42d3-a456-426614174199" },
      "123e4567-e89b-42d3-a456-426614174152"),
    error => error.code === "PARTNER_CAPACITY_RESERVATION_DECLARATION_NOT_FOUND"
  );

  const approved = await store.transitionPartnerCapacityReservation(
    "user-three", orgThree, requested.id, "provider_approved", null,
    "123e4567-e89b-42d3-a456-426614174153", "123e4567-e89b-42d3-a456-426614174163"
  );
  assert.equal(approved.latest_action, "provider_approved");
  const confirmed = await store.transitionPartnerCapacityReservation(
    "user-two-admin", orgTwo, requested.id, "requester_confirmed", null,
    "123e4567-e89b-42d3-a456-426614174154", "123e4567-e89b-42d3-a456-426614174164"
  );
  assert.equal(confirmed.latest_action, "requester_confirmed");

  const competingInput = { ...requestInput, quantity: 3 };
  const concurrent = await Promise.allSettled([
    store.createPartnerCapacityReservation("user-two-admin", orgTwo, competingInput,
      "123e4567-e89b-42d3-a456-426614174155", "123e4567-e89b-42d3-a456-426614174165"),
    store.createPartnerCapacityReservation("user-two-admin", orgTwo, competingInput,
      "123e4567-e89b-42d3-a456-426614174156", "123e4567-e89b-42d3-a456-426614174166")
  ]);
  assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(concurrent.filter(result => result.status === "rejected"
    && result.reason.code === "23P01").length, 1);

  const withdrawn = await store.withdrawPartnerCapacity("user-three", orgThree, declaration.declaration_id,
    "The provider is withdrawing uncommitted capacity while honoring the confirmed reservation.",
    "123e4567-e89b-42d3-a456-426614174158", "123e4567-e89b-42d3-a456-426614174167");
  assert.equal(withdrawn.action, "withdrawn");

  const consumed = await store.transitionPartnerCapacityReservation(
    "user-three", orgThree, requested.id, "consumed", null,
    "123e4567-e89b-42d3-a456-426614174157", "123e4567-e89b-42d3-a456-426614174168"
  );
  assert.equal(consumed.latest_action, "consumed");
  const providerList = await store.listPartnerCapacityReservations("user-three", orgThree);
  const requesterList = await store.listPartnerCapacityReservations("user-two-admin", orgTwo);
  assert.ok(providerList.data.some(row => row.id === requested.id));
  assert.ok(requesterList.data.some(row => row.id === requested.id));
  const reservationHistory = providerList.data.find(row => row.id === requested.id).events;
  assert.deepEqual(reservationHistory.map(event => event.action), ["requested", "provider_approved", "requester_confirmed", "consumed"]);
  assert.equal((await store.listPartnerCapacityReservations("user-four", orgFour)).data.length, 0);

  await assert.rejects(
    () => runtime.query("UPDATE partner_capacity_reservations SET quantity = 9 WHERE id = $1", [requested.id]),
    /permission denied/
  );
  await assert.rejects(
    () => runtime.query("DELETE FROM partner_capacity_reservation_events WHERE reservation_id = $1", [requested.id]),
    /permission denied/
  );
  const audit = await store.listAuditEvents("user-three", orgThree, { limit: 100 });
  assert.ok(audit.some(event => event.action === "partner.capacity_reservation_provider_approved"));
  assert.ok(audit.some(event => event.action === "partner.capacity_reservation_consumed"));
});
