import test from "node:test";
import { assert, Pool, spawn, spawnSync, createServer, readFile, createHash, PostgresStore, importCatalogue, verifyDueSources, countSourceReviewQueue, decideSourceReview, listSourceReviewQueue, listSourceReviewHistory, getSourceReviewSummary, getSourceReviewSnapshot, validateNeedSubmission, listPartnerProfileReviewQueue, listPartnerProfileVerificationHistory, decidePartnerProfileReview, listNeedEvidenceReviewQueue, decideNeedEvidence, decideOpportunitySignal, listOpportunitySignals, listOpportunitySignalReviewQueue, listOpportunitySignalReviewHistory, databaseUrl, enabled, admin, runtime, monitorPool, reviewerPool, store, freePort, orgOne, orgTwo, orgThree, orgFour, orgFive, orgSix, orgSeven } from "./postgres.integration/setup.js";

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
