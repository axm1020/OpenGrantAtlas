import test from "node:test";
import { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory, databaseUrl, enabled, admin, runtime, monitorPool, reviewerPool, store, freePort, orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven } from "./postgres.integration/setup.js";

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
