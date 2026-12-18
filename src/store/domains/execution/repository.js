import { createHash, randomUUID } from "node:crypto";

export function attachCoalitionExecutionRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createEvaluatorAppointmentSnapshot, createIndependentVerificationRecord, verifyAuditEvents
}) {
  class CoalitionExecutionRepository extends PostgresStore {
    async createCoalitionExecutionWorkspaceFromAgreement(client, principalId, organizationId, agreement, requestId = null) {
    const state = await this.getOpportunityPartnerScopeAgreement(client, agreement.id);
    if (!state || state.approved_parties !== 2 || state.revocation_events !== 0) {
      const error = new Error("coalition_execution_requires_dual_party_scope_approval");
      error.code = "COALITION_EXECUTION_NOT_APPROVED";
      throw error;
    }
    const payload = { agreementId: agreement.id, candidateVersion: state.candidate_version, scopeSnapshot: state.scope_snapshot };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    const workspaceId = randomUUID();
    await client.query(
      `INSERT INTO coalition_execution_workspaces
        (id, agreement_id, candidate_owner_organization_id, partner_organization_id,
         candidate_id, candidate_version, scope_snapshot, created_by,
         idempotency_key, request_fingerprint, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`,
      [workspaceId, agreement.id, agreement.candidate_owner_organization_id,
        agreement.partner_organization_id, agreement.candidate_id, agreement.candidate_version,
        JSON.stringify(agreement.scope_snapshot), principalId, randomUUID(), fingerprint, requestId]
    );
    await appendAuditEvent(client, {
      organizationId, principalId, action: "coalition_execution.workspace_created",
      resourceType: "coalition_execution_workspace", resourceId: workspaceId, requestId,
      payload: { agreementId: agreement.id, candidateId: agreement.candidate_id,
        candidateVersion: agreement.candidate_version, partnerOrganizationId: agreement.partner_organization_id }
    });
    return workspaceId;
    }
    
    async listCoalitionExecutionWorkspaces(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT w.*, a.scope_snapshot AS agreed_scope_snapshot, a.accepted_proposal_version,
                (SELECT count(*)::int FROM coalition_execution_milestones m WHERE m.workspace_id = w.id) AS total_milestones,
                (SELECT count(*)::int FROM coalition_execution_milestones m WHERE m.workspace_id = w.id AND m.status = 'accepted') AS accepted_milestones,
                (SELECT count(*)::int FROM coalition_execution_evidence e WHERE e.workspace_id = w.id) AS evidence_count,
                (SELECT count(*)::int FROM coalition_execution_outcomes o WHERE o.workspace_id = w.id) AS outcome_count
           FROM coalition_execution_workspaces w
           JOIN opportunity_partner_scope_agreements a ON a.id = w.agreement_id
          WHERE w.candidate_owner_organization_id = $1 OR w.partner_organization_id = $1
          ORDER BY w.created_at DESC`,
        [organizationId]
      );
      return { data: result.rows };
    });
    }
    
    async listCoalitionExecutionMilestones(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT m.*,
                latest.action AS latest_action, latest.note AS latest_note,
                latest.created_at AS latest_event_at
           FROM coalition_execution_milestones m
           LEFT JOIN LATERAL (
             SELECT action, note, created_at FROM coalition_execution_milestone_events
              WHERE milestone_id = m.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE m.workspace_id = $1
          ORDER BY m.milestone_number ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
    }
    
    async listCoalitionExecutionEvidence(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT e.*,
                latest.decision AS latest_review_decision,
                latest.note AS latest_review_note,
                latest.created_at AS latest_reviewed_at,
                latest.reviewer_organization_id
           FROM coalition_execution_evidence e
           LEFT JOIN LATERAL (
             SELECT decision, note, created_at, reviewer_organization_id
               FROM coalition_execution_evidence_review_events
              WHERE evidence_id = e.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE e.workspace_id = $1
          ORDER BY e.created_at ASC, e.id ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
    }
    
    async createCoalitionExecutionMilestone(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "idempotency key");
    const targetDate = input?.targetDate == null ? null : String(input.targetDate);
    if (!input || typeof input.title !== "string" || input.title.trim().length < 5 || input.title.length > 240
      || typeof input.description !== "string" || input.description.trim().length < 20 || input.description.length > 3000
      || typeof input.responsibleOrganizationId !== "string"
      || !Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length < 1 || input.acceptanceCriteria.length > 30
      || input.acceptanceCriteria.some(value => typeof value !== "string" || value.trim().length < 3 || value.length > 500)
      || (targetDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(targetDate))) {
      throw new TypeError("A bounded milestone title, description, responsible coalition party, acceptance criteria, and optional target date are required");
    }
    const payload = { workspaceId, ...input, targetDate };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_milestones WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_milestone_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const workspace = await client.query("SELECT * FROM coalition_execution_workspaces WHERE id = $1", [workspaceId]);
      if (!workspace.rows[0] || ![workspace.rows[0].candidate_owner_organization_id, workspace.rows[0].partner_organization_id].includes(organizationId)) {
        const error = new Error("coalition_execution_workspace_not_found");
        error.code = "COALITION_EXECUTION_WORKSPACE_NOT_FOUND";
        throw error;
      }
      const number = await client.query(
        "SELECT COALESCE(max(milestone_number),0)::int + 1 AS next_number FROM coalition_execution_milestones WHERE workspace_id = $1",
        [workspaceId]
      );
      const id = randomUUID();
      const result = await client.query(
        `INSERT INTO coalition_execution_milestones
          (id, workspace_id, milestone_number, title, description, responsible_organization_id,
           target_date, acceptance_criteria, created_by, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)
         RETURNING *`,
        [id, workspaceId, number.rows[0].next_number, input.title.trim(), input.description.trim(),
          input.responsibleOrganizationId, targetDate, JSON.stringify(input.acceptanceCriteria), principalId,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.milestone_created",
        resourceType: "coalition_execution_milestone", resourceId: id, requestId,
        payload: { workspaceId, milestoneNumber: number.rows[0].next_number,
          responsibleOrganizationId: input.responsibleOrganizationId, targetDate }
      });
      return { ...result.rows[0], replayed: false };
    });
    }
    
    async transitionCoalitionExecutionMilestone(principalId, organizationId, milestoneId, action, input, idempotencyKey, requestId = null) {
    assertUuid(milestoneId, "coalition execution milestone");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["started", "blocked", "submitted", "accepted", "rejected", "reopened", "cancelled"].includes(action)) {
      throw new TypeError("Unsupported coalition milestone transition");
    }
    const note = typeof input?.note === "string" ? input.note.trim() : null;
    const payload = { milestoneId, action, note };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_milestone_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_milestone_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getCoalitionExecutionMilestone(client, milestoneId, true);
      }
      const milestone = await client.query(
        "SELECT id, workspace_id, responsible_organization_id FROM coalition_execution_milestones WHERE id = $1",
        [milestoneId]
      );
      if (!milestone.rows[0]) {
        const error = new Error("coalition_execution_milestone_not_found");
        error.code = "COALITION_EXECUTION_MILESTONE_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_milestone_events
          (milestone_id, workspace_id, actor_organization_id, actor_principal_id,
           action, note, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, action, created_at`,
        [milestoneId, milestone.rows[0].workspace_id, organizationId, principalId,
          action, note, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.milestone.${action}`,
        resourceType: "coalition_execution_milestone", resourceId: milestoneId, requestId,
        payload: { eventId: result.rows[0].id, workspaceId: milestone.rows[0].workspace_id, note }
      });
      return this.getCoalitionExecutionMilestone(client, milestoneId, false);
    });
    }
    
    async getCoalitionExecutionMilestone(client, milestoneId, replayed = false) {
    const result = await client.query(
      `SELECT m.*,
              latest.action AS latest_action, latest.note AS latest_note,
              latest.created_at AS latest_event_at
         FROM coalition_execution_milestones m
         LEFT JOIN LATERAL (
           SELECT action, note, created_at FROM coalition_execution_milestone_events
            WHERE milestone_id = m.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
        WHERE m.id = $1`,
      [milestoneId]
    );
    return result.rows[0] ? { ...result.rows[0], replayed } : null;
    }
    
    async submitCoalitionExecutionEvidence(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input.title !== "string" || input.title.trim().length < 5 || input.title.length > 240
      || typeof input.description !== "string" || input.description.trim().length < 20 || input.description.length > 3000
      || typeof input.sourceUrl !== "string" || !/^https:\/\//i.test(input.sourceUrl)
      || typeof input.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.contentSha256)
      || !["deliverable", "verification", "financial_report", "beneficiary_feedback", "outcome_measure", "other"].includes(input.evidenceType)
      || (input.metricSnapshot !== undefined && (!input.metricSnapshot || typeof input.metricSnapshot !== "object" || Array.isArray(input.metricSnapshot)))) {
      throw new TypeError("A valid evidence type, title, description, HTTPS source, SHA-256 and optional metric snapshot are required");
    }
    const payload = { workspaceId, ...input };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query("SELECT id, request_fingerprint FROM coalition_execution_evidence WHERE idempotency_key = $1", [idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_evidence_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evidence
          (workspace_id, milestone_id, submitted_by_organization_id, submitted_by, evidence_type,
           title, description, source_url, content_sha256, measurement_period_start,
           measurement_period_end, metric_snapshot, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
         RETURNING *`,
        [workspaceId, input.milestoneId ?? null, organizationId, principalId, input.evidenceType,
          input.title.trim(), input.description.trim(), input.sourceUrl, input.contentSha256,
          input.measurementPeriodStart ?? null, input.measurementPeriodEnd ?? null,
          JSON.stringify(input.metricSnapshot ?? {}), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.evidence_submitted",
        resourceType: "coalition_execution_evidence", resourceId: result.rows[0].id, requestId,
        payload: { workspaceId, milestoneId: input.milestoneId ?? null,
          evidenceType: input.evidenceType, contentSha256: input.contentSha256 }
      });
      return { ...result.rows[0], replayed: false };
    });
    }
    
    async reviewCoalitionExecutionEvidence(principalId, organizationId, evidenceId, decision, note, idempotencyKey, requestId = null) {
    assertUuid(evidenceId, "coalition evidence");
    assertUuid(idempotencyKey, "evidence review idempotency key");
    if (!["accepted", "rejected"].includes(decision) || typeof note !== "string" || note.trim().length < 10 || note.trim().length > 2000) {
      throw new TypeError("An accepted/rejected evidence decision and reason are required");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({ evidenceId, decision, note: note.trim() })).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `coalition-evidence:${evidenceId}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_evidence_review_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_evidence_review_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const evidence = await client.query(
        "SELECT * FROM coalition_execution_evidence WHERE id = $1",
        [evidenceId]
      );
      if (!evidence.rows[0]) {
        const error = new Error("coalition_execution_evidence_not_found");
        error.code = "COALITION_EXECUTION_EVIDENCE_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evidence_review_events
          (evidence_id, workspace_id, reviewer_organization_id, reviewer,
           decision, note, content_sha256, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [evidenceId, evidence.rows[0].workspace_id, organizationId, principalId,
          decision, note.trim(), evidence.rows[0].content_sha256, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.evidence_${decision}`,
        resourceType: "coalition_execution_evidence", resourceId: evidenceId, requestId,
        payload: { reviewEventId: result.rows[0].id, contentSha256: evidence.rows[0].content_sha256, note: note.trim() }
      });
      return result.rows[0];
    });
    }
    
    async reportCoalitionExecutionOutcome(principalId, organizationId, workspaceId, evidenceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(evidenceId, "coalition evidence");
    assertUuid(idempotencyKey, "outcome idempotency key");
    if (!input || typeof input.metricCode !== "string" || input.metricCode.trim().length < 2 || input.metricCode.length > 100
      || typeof input.metricName !== "string" || input.metricName.trim().length < 3 || input.metricName.length > 240
      || typeof input.value !== "number" || !Number.isFinite(input.value)
      || typeof input.unit !== "string" || input.unit.trim().length < 1 || input.unit.length > 40
      || typeof input.measurementMethod !== "string" || input.measurementMethod.trim().length < 20 || input.measurementMethod.length > 2000
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.measurementPeriodStart)
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.measurementPeriodEnd)
      || input.measurementPeriodEnd < input.measurementPeriodStart) {
      throw new TypeError("A valid measured outcome, unit, methodology, and date-bounded reporting period are required");
    }
    const payload = { workspaceId, evidenceId, ...input };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query("SELECT id, request_fingerprint FROM coalition_execution_outcomes WHERE idempotency_key = $1", [idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_outcome_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const outcomeContext = await client.query(
        `SELECT e.workspace_id, e.submitted_by_organization_id, r.decision
           FROM coalition_execution_evidence e
           JOIN coalition_execution_evidence_review_events r ON r.evidence_id = e.id
          WHERE e.id = $1
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
        [evidenceId]
      );
      if (!outcomeContext.rows[0] || outcomeContext.rows[0].workspace_id !== workspaceId
        || outcomeContext.rows[0].submitted_by_organization_id !== organizationId
        || outcomeContext.rows[0].decision !== "accepted") {
        const error = new Error("coalition_outcome_requires_accepted_evidence");
        error.code = "COALITION_EXECUTION_EVIDENCE_NOT_ACCEPTED";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_outcomes
          (workspace_id, evidence_id, reported_by_organization_id, metric_code, metric_name,
           metric_value, unit, baseline_value, target_value, measurement_method,
           measurement_period_start, measurement_period_end, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [workspaceId, evidenceId, organizationId, input.metricCode.trim(), input.metricName.trim(),
          input.value, input.unit.trim(), input.baselineValue ?? null, input.targetValue ?? null,
          input.measurementMethod.trim(), input.measurementPeriodStart, input.measurementPeriodEnd,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.outcome_reported",
        resourceType: "coalition_execution_outcome", resourceId: result.rows[0].id, requestId,
        payload: { workspaceId, evidenceId, metricCode: input.metricCode.trim(),
          metricValue: input.value, unit: input.unit.trim(),
          verificationStatus: "reported", measurementPeriodStart: input.measurementPeriodStart,
          measurementPeriodEnd: input.measurementPeriodEnd }
      });
      return { ...result.rows[0], replayed: false };
    });
    }
    
    async verifyAuditChain(principalId, organizationId, { maxEvents = 10_000 } = {}) {
    const safeLimit = Number.isSafeInteger(maxEvents) ? Math.min(10_000, Math.max(1, maxEvents)) : 10_000;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [events, total] = await Promise.all([
        client.query(
          `SELECT organization_id, sequence_no, actor_principal_id, action,
                  resource_type, resource_id, request_id, payload,
                  previous_hash, event_hash, occurred_at
             FROM audit_events
            WHERE organization_id = $1
            ORDER BY sequence_no ASC
            LIMIT $2`,
          [organizationId, safeLimit]
        ),
        client.query(
          "SELECT count(*)::int AS count FROM audit_events WHERE organization_id = $1",
          [organizationId]
        )
      ]);
      return verifyAuditEvents(events.rows, total.rows[0]?.count ?? 0);
    });
    }
    
    
    async recordCoalitionExecutionEvaluatorAuthorization(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "evaluator authorization idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !["authorized", "revoked"].includes(input.action)
      || typeof input.evaluatorOrganizationId !== "string") {
      throw new TypeError("A valid evaluator organization and authorization action are required");
    }
    assertUuid(input.evaluatorOrganizationId, "evaluator organization");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const workspace = await client.query(
        "SELECT candidate_owner_organization_id, partner_organization_id, status FROM coalition_execution_workspaces WHERE id = $1",
        [workspaceId]
      );
      const row = workspace.rows[0];
      if (!row || ![row.candidate_owner_organization_id, row.partner_organization_id].includes(organizationId)) {
        const error = new Error("coalition_execution_workspace_not_found");
        error.code = "COALITION_EXECUTION_WORKSPACE_NOT_FOUND";
        throw error;
      }
      const appointment = createEvaluatorAppointmentSnapshot({
        workspaceId,
        evaluatorOrganizationId: input.evaluatorOrganizationId,
        partyOrganizationIds: [row.candidate_owner_organization_id, row.partner_organization_id],
        independenceDeclaration: input.independenceDeclaration,
        conflictDisclosure: input.conflictDisclosure
      });
      if (input.appointmentSnapshotSha256 && input.appointmentSnapshotSha256 !== appointment.appointmentSnapshotSha256) {
        const error = new Error("evaluator_appointment_snapshot_mismatch");
        error.code = "EVALUATOR_APPOINTMENT_SNAPSHOT_MISMATCH";
        throw error;
      }
      const payload = {
        workspaceId, evaluatorOrganizationId: input.evaluatorOrganizationId,
        action: input.action, appointmentSnapshotSha256: appointment.appointmentSnapshotSha256,
        independenceDeclaration: appointment.independenceDeclaration,
        conflictDisclosure: appointment.conflictDisclosure
      };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_evaluator_authorization_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("evaluator_authorization_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true, appointmentSnapshotSha256: appointment.appointmentSnapshotSha256 };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evaluator_authorization_events
          (workspace_id, evaluator_organization_id, authorizing_organization_id,
           actor_principal_id, action, appointment_snapshot_sha256, independence_declaration,
           conflict_disclosure, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
         RETURNING id, action, appointment_snapshot_sha256, created_at`,
        [workspaceId, input.evaluatorOrganizationId, organizationId, principalId, input.action,
          appointment.appointmentSnapshotSha256, appointment.independenceDeclaration,
          JSON.stringify(appointment.conflictDisclosure), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.evaluator_${input.action}`,
        resourceType: "coalition_execution_workspace", resourceId: workspaceId, requestId,
        payload: { evaluatorOrganizationId: input.evaluatorOrganizationId,
          appointmentSnapshotSha256: appointment.appointmentSnapshotSha256,
          authorizationEventId: result.rows[0].id }
      });
      return { ...result.rows[0], replayed: false };
    });
    }
    
    async recordCoalitionExecutionIndependentVerification(principalId, evaluatorOrganizationId, input, idempotencyKey, requestId = null) {
    assertUuid(evaluatorOrganizationId, "evaluator organization");
    assertUuid(input?.workspaceId, "coalition execution workspace");
    assertUuid(input?.outcomeId, "coalition execution outcome");
    assertUuid(input?.evidenceId, "coalition execution evidence");
    assertUuid(idempotencyKey, "independent verification idempotency key");
    const record = createIndependentVerificationRecord(input);
    const payload = {
      workspaceId: input.workspaceId, outcomeId: input.outcomeId, evidenceId: input.evidenceId,
      evaluatorOrganizationId, ...record
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, evaluatorOrganizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_independent_verifications WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("independent_verification_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_independent_verifications
          (workspace_id, outcome_id, evidence_id, evaluator_organization_id, reviewer_principal_id,
           decision, evidence_sha256, appointment_snapshot_sha256, methodology, findings, limitations,
           verified_metric_value, verified_unit, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [input.workspaceId, input.outcomeId, input.evidenceId, evaluatorOrganizationId, principalId,
          record.decision, record.evidenceSha256, record.appointmentSnapshotSha256, record.methodology,
          record.findings, record.limitations, record.verifiedMetricValue, record.verifiedUnit,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId: evaluatorOrganizationId, principalId,
        action: `coalition_execution.outcome_${record.decision}`,
        resourceType: "coalition_execution_outcome", resourceId: input.outcomeId, requestId,
        payload: { verificationId: result.rows[0].id, evidenceId: input.evidenceId,
          evidenceSha256: record.evidenceSha256, appointmentSnapshotSha256: record.appointmentSnapshotSha256 }
      });
      return { ...result.rows[0], replayed: false };
    });
    }
    
    async listCoalitionExecutionIndependentVerifications(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT * FROM coalition_execution_independent_verifications
          WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
    }
    
    
  }
  for (const name of Object.getOwnPropertyNames(CoalitionExecutionRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(CoalitionExecutionRepository.prototype, name)
    );
  }
}
