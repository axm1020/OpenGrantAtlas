import test from "node:test";
import { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory, databaseUrl, enabled, admin, runtime, monitorPool, reviewerPool, store, freePort, orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven } from "./postgres.integration/setup.js";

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
