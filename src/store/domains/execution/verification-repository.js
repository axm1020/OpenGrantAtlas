import { createHash, randomUUID } from "node:crypto";

export function attachCoalitionExecutionVerificationRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createEvaluatorAppointmentSnapshot, createIndependentVerificationRecord, verifyAuditEvents
}) {
  class CoalitionExecutionVerificationMethods extends PostgresStore {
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
  for (const name of Object.getOwnPropertyNames(CoalitionExecutionVerificationMethods.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(PostgresStore.prototype, name,
      Object.getOwnPropertyDescriptor(CoalitionExecutionVerificationMethods.prototype, name));
  }
}
