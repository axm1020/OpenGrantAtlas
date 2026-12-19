import { createHash } from "node:crypto";

export function attachFundingProgramRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals
}) {
  class FundingProgramRepository extends PostgresStore {
  async createFundingProgramConcept(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || typeof input.title !== "string" || input.title.trim().length < 8 || input.title.trim().length > 240
      || !input.concept || typeof input.concept !== "object" || Array.isArray(input.concept)) {
      throw new TypeError("A title and structured concept object are required");
    }
    const sourceNeedIds = input.sourceNeedIds;
    if (!Array.isArray(sourceNeedIds) || sourceNeedIds.length < 2 || sourceNeedIds.length > 30) {
      throw new TypeError("A candidate must reference between 2 and 30 source needs");
    }
    for (const id of sourceNeedIds) assertUuid(id, "source need");
    const uniqueNeedIds = [...new Set(sourceNeedIds.map(id => id.toLowerCase()))].sort();
    if (uniqueNeedIds.length !== sourceNeedIds.length) throw new TypeError("Source need IDs must be unique");
    const conceptJson = canonicalJson(input.concept);
    if (Buffer.byteLength(conceptJson, "utf8") > 50_000) throw new TypeError("Concept snapshot exceeds 50 KB");
    const title = input.title.trim();
    const fingerprint = createHash("sha256").update(canonicalJson({
      title, concept: input.concept, sourceNeedIds: uniqueNeedIds
    })).digest("hex");

    return this.withTenant(principalId, organizationId, "write", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `funding-program-concept-create:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint FROM funding_program_concepts
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("funding_program_concept_idempotency_key_reused");
          error.code = "FUNDING_PROGRAM_CONCEPT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const existing = await client.query(
          `SELECT c.id, c.title, c.concept, c.source_need_ids, c.lifecycle_state,
                  c.version, c.created_at, c.updated_at, r.snapshot_sha256,
                  r.source_organization_ids
             FROM funding_program_concepts c
             JOIN funding_program_concept_revisions r
               ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
            WHERE c.organization_id = $1 AND c.id = $2`,
          [organizationId, prior.rows[0].id]
        );
        const summary = await client.query(
          "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
          [organizationId, prior.rows[0].id, existing.rows[0].version]
        );
        const approvalSummary = summary.rows[0];
        return {
          ...existing.rows[0], approvalSummary,
          readyForPartnerOutreach: approvalSummary.total_originators > 0
            && approvalSummary.approved_originators === approvalSummary.total_originators
            && approvalSummary.source_access_valid === true,
          replayed: true
        };
      }

      const needs = await client.query(
        `SELECT n.id, n.organization_id
           FROM unfunded_needs n
          WHERE n.id = ANY($1::uuid[]) AND n.status = 'submitted'
            AND EXISTS (
              SELECT 1 FROM need_evidence e
               WHERE e.organization_id = n.organization_id AND e.need_id = n.id
                 AND e.review_status = 'verified'
            )
          ORDER BY n.id`,
        [uniqueNeedIds]
      );
      if (needs.rows.length !== uniqueNeedIds.length) {
        const error = new Error("candidate_source_needs_must_be_accessible_and_evidence_verified");
        error.code = "FUNDING_PROGRAM_CONCEPT_SOURCE_NEEDS_NOT_VERIFIED";
        throw error;
      }
      const originatorOrganizationIds = [...new Set(needs.rows.map(row => row.organization_id))].sort();
      const snapshot = {
        title, concept: input.concept, sourceNeedIds: uniqueNeedIds,
        sourceOrganizationIds: originatorOrganizationIds, version: 1
      };
      const snapshotHash = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const inserted = await client.query(
        `INSERT INTO funding_program_concepts
          (organization_id, created_by, title, concept, source_need_ids,
           lifecycle_state, version, idempotency_key, request_fingerprint)
         VALUES ($1,$2,$3,$4::jsonb,$5,'awaiting_consent',1,$6,$7)
         RETURNING id, title, concept, source_need_ids, lifecycle_state, version, created_at, updated_at`,
        [organizationId, principalId, title, JSON.stringify(input.concept),
          uniqueNeedIds, idempotencyKey, fingerprint]
      );
      const candidate = inserted.rows[0];
      await client.query(
        `INSERT INTO funding_program_concept_revisions
          (organization_id, concept_id, version, title, concept_snapshot,
           source_need_ids, source_organization_ids, snapshot_sha256, created_by)
         VALUES ($1,$2,1,$3,$4::jsonb,$5,$6,$7,$8)`,
        [organizationId, candidate.id, title, JSON.stringify(input.concept),
          uniqueNeedIds, originatorOrganizationIds, snapshotHash, principalId]
      );
      for (const originatorId of originatorOrganizationIds) {
        await client.query(
          `INSERT INTO funding_program_concept_originators
            (candidate_owner_organization_id, concept_id, originator_organization_id)
           VALUES ($1,$2,$3)`,
          [organizationId, candidate.id, originatorId]
        );
      }
      await appendAuditEvent(client, {
        organizationId, principalId, action: "opportunity_candidate.created",
        resourceType: "funding_program_concept", resourceId: candidate.id, requestId,
        payload: {
          version: 1, sourceNeedCount: uniqueNeedIds.length,
          originatorCount: originatorOrganizationIds.length,
          snapshotSha256: snapshotHash, lifecycleState: "awaiting_consent"
        }
      });
      const summary = await client.query(
        "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,1)",
        [organizationId, candidate.id]
      );
      return {
        ...candidate, source_organization_ids: originatorOrganizationIds,
        snapshot_sha256: snapshotHash, approvalSummary: summary.rows[0],
        readyForPartnerOutreach: false, replayed: false
      };
    });
  }

  async reviseFundingProgramConcept(principalId, organizationId, candidateId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || typeof input.title !== "string" || input.title.trim().length < 8 || input.title.trim().length > 240
      || !input.concept || typeof input.concept !== "object" || Array.isArray(input.concept)) {
      throw new TypeError("A candidate version, title, and structured concept object are required");
    }
    const title = input.title.trim();
    const conceptJson = canonicalJson(input.concept);
    if (Buffer.byteLength(conceptJson, "utf8") > 50_000) {
      throw new TypeError("Concept snapshot exceeds 50 KB");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({
      candidateId, expectedVersion: input.expectedVersion, title, concept: input.concept
    })).digest("hex");

    return this.withTenant(principalId, organizationId, "write", async client => {
      const current = await client.query(
        `SELECT r.source_need_ids, r.source_organization_ids
           FROM funding_program_concept_revisions r
          WHERE r.organization_id = $1 AND r.concept_id = $2 AND r.version = $3`,
        [organizationId, candidateId, input.expectedVersion]
      );
      if (!current.rows[0]) {
        const error = new Error("candidate_revision_not_found");
        error.code = "CANDIDATE_REVISION_NOT_FOUND";
        throw error;
      }
      const sourceNeedIds = [...current.rows[0].source_need_ids].sort();
      const sourceOrganizationIds = [...current.rows[0].source_organization_ids].sort();
      const nextVersion = input.expectedVersion + 1;
      const snapshot = {
        title, concept: input.concept, sourceNeedIds,
        sourceOrganizationIds, version: nextVersion
      };
      const snapshotSha256 = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const result = await client.query(
        `SELECT * FROM revise_funding_program_concept(
          $1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9
        )`,
        [organizationId, candidateId, input.expectedVersion, title,
          JSON.stringify(input.concept), snapshotSha256, idempotencyKey,
          fingerprint, requestId]
      );
      const revision = result.rows[0];
      if (!revision.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId, action: "opportunity_candidate.revised",
          resourceType: "funding_program_concept", resourceId: candidateId, requestId,
          payload: {
            previousVersion: input.expectedVersion,
            version: revision.revision_version,
            snapshotSha256: revision.snapshot_sha256,
            sourceNeedSetChanged: false,
            lifecycleState: "awaiting_consent"
          }
        });
      }
      const [candidate, summary] = await Promise.all([
        client.query(
          `SELECT c.id, r.title, r.concept_snapshot AS concept, r.source_need_ids,
                  c.lifecycle_state, r.version, c.created_at, c.updated_at
             FROM funding_program_concept_revisions r
             JOIN funding_program_concepts c
               ON c.organization_id = r.organization_id AND c.id = r.concept_id
            WHERE r.organization_id = $1 AND r.concept_id = $2 AND r.id = $3`,
          [organizationId, candidateId, revision.revision_id]
        ),
        client.query(
          "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
          [organizationId, candidateId, revision.revision_version]
        )
      ]);
      const approvalSummary = summary.rows[0];
      return {
        ...candidate.rows[0],
        revisionId: revision.revision_id,
        snapshot_sha256: revision.snapshot_sha256,
        approvalSummary,
        readyForPartnerOutreach: candidate.rows[0].lifecycle_state === "approved"
          && candidate.rows[0].version === revision.revision_version
          && approvalSummary.total_originators > 0
          && approvalSummary.approved_originators === approvalSummary.total_originators
          && approvalSummary.source_access_valid === true,
        replayed: revision.replayed
      };
    });
  }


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

  async listFundingProgramConcepts(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [page, total] = await Promise.all([
        client.query(
          `SELECT c.id, c.title, c.concept, c.source_need_ids, c.lifecycle_state,
                  c.version, c.created_at, c.updated_at, r.snapshot_sha256,
                  r.source_organization_ids, approval.total_originators,
                  approval.approved_originators, approval.pending_originators,
                  approval.source_access_valid, approval.approvals
             FROM funding_program_concepts c
             JOIN funding_program_concept_revisions r
               ON r.organization_id = c.organization_id AND r.concept_id = c.id
              AND r.version = c.version
             CROSS JOIN LATERAL get_funding_program_concept_approval_summary(
               c.organization_id, c.id, c.version
             ) approval
            WHERE c.organization_id = $1
            ORDER BY c.updated_at DESC, c.id ASC LIMIT $2 OFFSET $3`,
          [organizationId, safeLimit, safeOffset]
        ),
        client.query("SELECT count(*)::int AS count FROM funding_program_concepts WHERE organization_id = $1", [organizationId])
      ]);
      const data = page.rows.map(candidate => ({
        ...candidate,
        approvalSummary: {
          total_originators: candidate.total_originators,
          approved_originators: candidate.approved_originators,
          pending_originators: candidate.pending_originators,
          source_access_valid: candidate.source_access_valid,
          approvals: candidate.approvals
        },
        readyForPartnerOutreach: candidate.total_originators > 0
          && candidate.approved_originators === candidate.total_originators
          && candidate.source_access_valid === true
      }));
      const count = total.rows[0]?.count ?? 0;
      return { data, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + data.length < count };
    });
  }

  async recordFundingProgramConceptApproval(principalId, originatorOrganizationId, input, idempotencyKey, requestId = null) {
    assertUuid(input?.candidateOwnerOrganizationId, "candidate owner organization");
    assertUuid(input?.conceptId, "candidate");
    assertUuid(idempotencyKey, "idempotency key");
    if (!Number.isSafeInteger(input.version) || input.version < 1
      || typeof input.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.snapshotSha256)
      || !["approved", "revoked"].includes(input.action)) {
      throw new TypeError("A valid candidate version, snapshot hash, and approval action are required");
    }
    const payload = {
      candidateOwnerOrganizationId: input.candidateOwnerOrganizationId,
      conceptId: input.conceptId, version: input.version,
      snapshotSha256: input.snapshotSha256, action: input.action
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, originatorOrganizationId, "administer", async client => {
      const result = await client.query(
        `SELECT * FROM record_funding_program_concept_approval(
          $1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.candidateOwnerOrganizationId, input.conceptId, input.version,
          input.snapshotSha256, input.action, idempotencyKey, fingerprint, requestId]
      );
      const event = result.rows[0];
      if (!event.replayed) {
        await appendAuditEvent(client, {
          organizationId: originatorOrganizationId, principalId,
          action: `opportunity_candidate.originator_${input.action}`,
          resourceType: "funding_program_concept", resourceId: input.conceptId, requestId,
          payload: {
            candidateOwnerOrganizationId: input.candidateOwnerOrganizationId,
            version: input.version, snapshotSha256: input.snapshotSha256,
            approvalEventId: event.event_id, allOriginatorsApproved: event.all_originators_approved
          }
        });
      }
      return event;
    });
  }

  }
  for (const name of Object.getOwnPropertyNames(FundingProgramRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(FundingProgramRepository.prototype, name)
    );
  }
}
