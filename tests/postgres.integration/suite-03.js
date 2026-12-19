import test from "node:test";
import { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory, databaseUrl, enabled, admin, runtime, monitorPool, reviewerPool, store, freePort, orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven } from "./postgres.integration/setup.js";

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

