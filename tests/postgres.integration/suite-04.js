import test from "node:test";
import { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory, databaseUrl, enabled, admin, runtime, monitorPool, reviewerPool, store, freePort, orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven } from "./postgres.integration/setup.js";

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