import { createHash } from "node:crypto";

export function attachFundingProgramSourceAmendmentRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals
}) {
  class FundingProgramSourceAmendmentMethods extends PostgresStore {
  async createFundingProgramConceptSourceAmendment(principalId, organizationId, candidateId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || typeof input.baseSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.baseSnapshotSha256)
      || !Array.isArray(input.sourceNeedIds) || input.sourceNeedIds.length < 2 || input.sourceNeedIds.length > 30
      || typeof input.reason !== "string" || input.reason.trim().length < 20 || input.reason.trim().length > 2000) {
      throw new TypeError("A base revision, 2 to 30 source needs, and a 20 to 2,000 character reason are required");
    }
    const sourceNeedIds = input.sourceNeedIds.map(id => {
      assertUuid(id, "source need");
      return id.toLowerCase();
    }).sort();
    if (new Set(sourceNeedIds).size !== sourceNeedIds.length) throw new TypeError("Source need IDs must be unique");
    const reason = input.reason.normalize("NFKC").trim();
    const request = {
      candidateId, expectedVersion: input.expectedVersion,
      baseSnapshotSha256: input.baseSnapshotSha256, sourceNeedIds, reason
    };
    const fingerprint = createHash("sha256").update(canonicalJson(request)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query(
        "SELECT id, concept_id, base_version, base_snapshot_sha256, " +
        "proposed_source_need_ids, proposed_source_organization_ids, reason, " +
        "snapshot_sha256, revision_snapshot_sha256, status, request_fingerprint " +
        "FROM funding_program_concept_source_amendments " +
        "WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        const saved = prior.rows[0];
        if (saved.concept_id !== candidateId || saved.request_fingerprint !== fingerprint) {
          const error = new Error("candidate_source_amendment_idempotency_key_reused");
          error.code = "CANDIDATE_SOURCE_AMENDMENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return {
          id: saved.id, candidateId, baseVersion: saved.base_version,
          baseSnapshotSha256: saved.base_snapshot_sha256,
          sourceNeedIds: saved.proposed_source_need_ids,
          sourceOrganizationIds: saved.proposed_source_organization_ids,
          reason: saved.reason, snapshotSha256: saved.snapshot_sha256,
          revisionSnapshotSha256: saved.revision_snapshot_sha256,
          status: saved.status, approvalSummary: null, replayed: true
        };
      }

      const context = await client.query(
        "SELECT * FROM get_funding_program_concept_source_amendment_context($1,$2,$3,$4,$5::uuid[])",
        [organizationId, candidateId, input.expectedVersion, input.baseSnapshotSha256, sourceNeedIds]
      );
      if (!context.rows[0]) {
        const error = new Error("candidate_source_amendment_base_not_found");
        error.code = "CANDIDATE_SOURCE_AMENDMENT_BASE_NOT_FOUND";
        throw error;
      }
      const base = context.rows[0];
      const amendment = createSourceSetAmendmentSnapshot({
        expectedVersion: input.expectedVersion,
        baseSnapshotSha256: input.baseSnapshotSha256,
        sourceNeedIds,
        reason
      }, {
        conceptId: candidateId,
        version: base.current_version,
        snapshotSha256: base.current_snapshot_sha256,
        title: base.current_title,
        concept: base.current_concept_snapshot,
        sourceNeedIds: base.current_source_need_ids,
        persistedSourceNeedOrganizations: base.source_need_organizations
      });
      const result = await client.query(
        "SELECT * FROM create_funding_program_concept_source_amendment($1,$2,$3,$4,$5::uuid[],$6::uuid[],$7,$8,$9,$10,$11,$12)",
        [organizationId, candidateId, input.expectedVersion, input.baseSnapshotSha256,
          sourceNeedIds, amendment.requiredApproverOrganizationIds, reason,
          amendment.snapshotSha256, amendment.revisionSnapshotSha256,
          idempotencyKey, fingerprint, requestId]
      );
      const saved = result.rows[0];
      if (!saved.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId, action: "opportunity_candidate.source_amendment.proposed",
          resourceType: "funding_program_concept_source_amendment",
          resourceId: saved.amendment_id, requestId,
          payload: {
            candidateId, baseVersion: input.expectedVersion,
            proposedSourceNeedCount: sourceNeedIds.length,
            proposedOriginatorCount: amendment.requiredApproverOrganizationIds.length,
            addedNeedIds: amendment.addedNeedIds,
            removedNeedIds: amendment.removedNeedIds,
            addedOriginatorIds: amendment.addedOriginatorIds,
            removedOriginatorIds: amendment.removedOriginatorIds,
            snapshotSha256: saved.snapshot_sha256,
            revisionSnapshotSha256: saved.revision_snapshot_sha256
          }
        });
      }
      const approvalSummary = summarizeSourceSetAmendmentApprovals({
        snapshotSha256: saved.snapshot_sha256,
        requiredApproverOrganizationIds: saved.proposed_source_organization_ids
      }, []);
      return {
        id: saved.amendment_id, candidateId,
        baseVersion: input.expectedVersion,
        baseSnapshotSha256: input.baseSnapshotSha256,
        sourceNeedIds,
        sourceOrganizationIds: saved.proposed_source_organization_ids,
        reason,
        snapshotSha256: saved.snapshot_sha256,
        revisionSnapshotSha256: saved.revision_snapshot_sha256,
        status: saved.amendment_status,
        addedNeedIds: amendment.addedNeedIds,
        removedNeedIds: amendment.removedNeedIds,
        addedOriginatorIds: amendment.addedOriginatorIds,
        removedOriginatorIds: amendment.removedOriginatorIds,
        approvalSummary, replayed: saved.replayed
      };
    });
  }


  async listFundingProgramConceptSourceAmendments(principalId, organizationId, candidateId, { limit = 50 } = {}) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const proposals = await client.query(
        "SELECT id, candidate_owner_organization_id, concept_id, base_version, " +
        "base_snapshot_sha256, proposed_source_need_ids, proposed_source_organization_ids, " +
        "reason, snapshot_sha256, revision_snapshot_sha256, status, created_by, created_at, updated_at " +
        "FROM funding_program_concept_source_amendments " +
        "WHERE concept_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
        [candidateId, safeLimit]
      );
      if (proposals.rows.length === 0) return { data: [], count: 0, limit: safeLimit };
      const amendmentIds = proposals.rows.map(row => row.id);
      const eventResult = await client.query(
        "SELECT id, amendment_id, snapshot_sha256, organization_id, actor_principal_id, action, created_at " +
        "FROM funding_program_concept_source_amendment_events " +
        "WHERE amendment_id = ANY($1::uuid[]) ORDER BY amendment_id, organization_id, created_at, id",
        [amendmentIds]
      );
      const eventsByAmendment = new Map();
      for (const event of eventResult.rows) {
        const key = event.amendment_id;
        if (!eventsByAmendment.has(key)) eventsByAmendment.set(key, []);
        eventsByAmendment.get(key).push({
          id: event.id,
          snapshotSha256: event.snapshot_sha256,
          organizationId: event.organization_id,
          actorPrincipalId: event.actor_principal_id,
          action: event.action,
          createdAt: event.created_at
        });
      }
      const data = proposals.rows.map(row => {
        const events = eventsByAmendment.get(row.id) ?? [];
        const requiredApproverOrganizationIds = row.proposed_source_organization_ids;
        const approvalSummary = row.candidate_owner_organization_id === organizationId
          ? summarizeSourceSetAmendmentApprovals({
            snapshotSha256: row.snapshot_sha256,
            requiredApproverOrganizationIds
          }, events)
          : null;
        return {
          id: row.id,
          candidateId: row.concept_id,
          baseVersion: row.base_version,
          baseSnapshotSha256: row.base_snapshot_sha256,
          sourceNeedIds: row.proposed_source_need_ids,
          sourceOrganizationIds: requiredApproverOrganizationIds,
          reason: row.reason,
          snapshotSha256: row.snapshot_sha256,
          revisionSnapshotSha256: row.revision_snapshot_sha256,
          status: row.status,
          createdBy: row.created_by,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          decisions: events,
          approvalSummary
        };
      });
      return { data, count: data.length, limit: safeLimit };
    });
  }


  async recordFundingProgramConceptSourceAmendmentDecision(principalId, organizationId, candidateId, amendmentId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(amendmentId, "source amendment");
    amendmentId = amendmentId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || typeof input.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.snapshotSha256)
      || !["approved", "rejected", "revoked"].includes(input.action)) {
      throw new TypeError("A proposal snapshot hash and supported decision are required");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({
      amendmentId, snapshotSha256: input.snapshotSha256, action: input.action
    })).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const proposal = await client.query(
        "SELECT id FROM funding_program_concept_source_amendments WHERE id = $1 AND concept_id = $2",
        [amendmentId, candidateId]
      );
      if (!proposal.rows[0]) {
        const error = new Error("candidate_source_amendment_not_found");
        error.code = "CANDIDATE_SOURCE_AMENDMENT_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        "SELECT * FROM record_funding_program_concept_source_amendment_decision($1,$2,$3,$4,$5,$6)",
        [amendmentId, input.snapshotSha256, input.action, idempotencyKey, fingerprint, requestId]
      );
      const decision = result.rows[0];
      if (!decision.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId,
          action: "opportunity_candidate.source_amendment." + (decision.amendment_status === "superseded" ? "superseded" : input.action),
          resourceType: "funding_program_concept_source_amendment",
          resourceId: amendmentId, requestId,
          payload: {
            amendmentId, snapshotSha256: input.snapshotSha256,
            eventId: decision.event_id, status: decision.amendment_status,
            allApproversApproved: decision.all_approvers_approved,
            revisionId: decision.revision_id,
            revisionVersion: decision.revision_version,
            revisionSnapshotSha256: decision.revision_snapshot_sha256
          }
        });
      }
      return decision;
    });
  }

  }
  for (const name of Object.getOwnPropertyNames(FundingProgramSourceAmendmentMethods.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(PostgresStore.prototype, name,
      Object.getOwnPropertyDescriptor(FundingProgramSourceAmendmentMethods.prototype, name));
  }
}
