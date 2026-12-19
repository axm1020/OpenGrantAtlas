import { createHash, randomUUID } from "node:crypto";

export function attachPartnerInvitationRepository(PostgresStore, helpers) {
  const { assertUuid, appendAuditEvent, canonicalJson } = helpers;
  class PartnerRepositoryMethods extends PostgresStore {
      async createPartnerConflictDisclosure(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(input.counterpartyOrganizationId, "counterparty organization");
        assertUuid(idempotencyKey, "idempotency key");
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-conflict:${organizationId}:${idempotencyKey}`
          ]);
          const prior = await client.query(
            `SELECT id, request_fingerprint FROM partner_conflict_disclosure_events
              WHERE idempotency_key = $1`, [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_conflict_idempotency_key_reused");
              error.code = "PARTNER_CONFLICT_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            const replay = await client.query(
              `SELECT id, organization_id, counterparty_organization_id, conflict_type,
                      relationship_description, disposition, valid_until, actor_principal_id, created_at
                 FROM partner_conflict_disclosure_events WHERE id = $1`, [prior.rows[0].id]
            );
            return { ...replay.rows[0], replayed: true };
          }
          const inserted = await client.query(
            `INSERT INTO partner_conflict_disclosure_events
              (organization_id, counterparty_organization_id, conflict_type,
               relationship_description, disposition, valid_until, actor_principal_id,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id, organization_id, counterparty_organization_id, conflict_type,
                       relationship_description, disposition, valid_until, actor_principal_id, created_at`,
            [organizationId, input.counterpartyOrganizationId, input.conflictType,
              input.relationshipDescription, input.disposition, input.validUntil,
              principalId, idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.conflict_disclosed",
            resourceType: "partner_conflict_disclosure", resourceId: event.id, requestId,
            payload: { counterpartyOrganizationId: input.counterpartyOrganizationId,
              conflictType: input.conflictType, disposition: input.disposition }
          });
          return { ...event, replayed: false };
        });
      }


      async listPartnerConflictDisclosures(principalId, organizationId, { counterpartyOrganizationId = null, limit = 50, offset = 0 } = {}) {
        if (counterpartyOrganizationId) assertUuid(counterpartyOrganizationId, "counterparty organization");
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `SELECT id, organization_id, counterparty_organization_id, conflict_type,
                    relationship_description, disposition, valid_until, actor_principal_id, created_at
               FROM partner_conflict_disclosure_events
              WHERE organization_id = $1
                AND ($2::uuid IS NULL OR counterparty_organization_id = $2)
              ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
            [organizationId, counterpartyOrganizationId, safeLimit, safeOffset]
          );
          return result.rows;
        });
      }

      async createOpportunityPartnerInvitation(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(input?.candidateId, "candidate");
        assertUuid(input?.partnerOrganizationId, "partner organization");
        assertUuid(idempotencyKey, "idempotency key");
        const expiresAt = Date.parse(input?.expiresAt);
        const now = Date.now();
        if (!input.scopeSnapshot || typeof input.scopeSnapshot !== "object" || Array.isArray(input.scopeSnapshot)
          || Buffer.byteLength(canonicalJson(input.scopeSnapshot), "utf8") > 20_000
          || !input.dueDiligenceSnapshot || typeof input.dueDiligenceSnapshot !== "object" || Array.isArray(input.dueDiligenceSnapshot)
          || Buffer.byteLength(canonicalJson(input.dueDiligenceSnapshot), "utf8") > 30_000
          || typeof input.message !== "string" || input.message.trim().length < 20 || input.message.length > 2_000
          || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 30 * 24 * 60 * 60 * 1000) {
          throw new TypeError("A bounded scope, due-diligence snapshot, message, and expiry within 30 days are required");
        }
        const payload = {
          candidateId: input.candidateId, partnerOrganizationId: input.partnerOrganizationId,
          scopeSnapshot: input.scopeSnapshot, dueDiligenceSnapshot: input.dueDiligenceSnapshot,
          message: input.message.trim(), expiresAt: new Date(expiresAt).toISOString()
        };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        const invitationId = randomUUID();
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation:${organizationId}:${idempotencyKey}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM opportunity_partner_invitations WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
            [organizationId, idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("opportunity_partner_invitation_idempotency_key_reused");
              error.code = "OPPORTUNITY_PARTNER_INVITATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerInvitation(client, prior.rows[0].id, true);
          }

          const candidate = await client.query(
            `SELECT c.id, c.version, c.lifecycle_state, r.snapshot_sha256,
                    approval.total_originators, approval.approved_originators,
                    approval.source_access_valid
               FROM funding_program_concepts c
               JOIN funding_program_concept_revisions r
                 ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
               CROSS JOIN LATERAL get_funding_program_concept_approval_summary(c.organization_id,c.id,c.version) approval
              WHERE c.organization_id = $1 AND c.id = $2`,
            [organizationId, input.candidateId]
          );
          const row = candidate.rows[0];
          if (!row || row.lifecycle_state !== "approved" || row.total_originators < 1
            || row.total_originators !== row.approved_originators || row.source_access_valid !== true) {
            const error = new Error("opportunity_candidate_not_ready_for_partner_outreach");
            error.code = "OPPORTUNITY_CANDIDATE_NOT_READY_FOR_PARTNER_OUTREACH";
            throw error;
          }
          if (input.partnerOrganizationId === organizationId) throw new TypeError("A partner invitation must target another organization");
          const profile = await client.query(
            `SELECT organization_id, public_name, website_url, sectors, geographies,
                    capabilities, verification_status, updated_at::text AS profile_updated_at
               FROM partner_directory_public WHERE organization_id = $1 AND verification_status = 'verified'`,
            [input.partnerOrganizationId]
          );
          if (!profile.rows[0]) {
            const error = new Error("partner_profile_not_verified_and_discoverable");
            error.code = "OPPORTUNITY_PARTNER_NOT_DISCOVERABLE";
            throw error;
          }
          const activeConflict = await client.query(
            `SELECT disposition FROM partner_conflict_disclosure_events
              WHERE organization_id = $1 AND counterparty_organization_id = $2
                AND (valid_until IS NULL OR valid_until > now())
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [organizationId, input.partnerOrganizationId]
          );
          const conflictDisposition = activeConflict.rows[0]?.disposition;
          if (conflictDisposition === "declared" || conflictDisposition === "recused"
            || (conflictDisposition === "mitigated"
              && (input.dueDiligenceSnapshot.conflictReview !== "mitigated"
                || typeof input.dueDiligenceSnapshot.mitigationPlan !== "string"
                || input.dueDiligenceSnapshot.mitigationPlan.trim().length < 20))) {
            const error = new Error("partner_invitation_conflict_review_required");
            error.code = "OPPORTUNITY_PARTNER_CONFLICT_REVIEW_REQUIRED";
            throw error;
          }
          const ownerConflictReview = input.dueDiligenceSnapshot.conflictReview;
          if (!["no_known_conflict", "mitigated"].includes(ownerConflictReview)
            || (ownerConflictReview === "mitigated"
              && (typeof input.dueDiligenceSnapshot.mitigationPlan !== "string"
                || input.dueDiligenceSnapshot.mitigationPlan.trim().length < 20
                || input.dueDiligenceSnapshot.mitigationPlan.length > 2_000))) {
            throw new TypeError("Originator due diligence must include a conflict declaration and mitigation plan when applicable");
          }
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-candidate-partner:${input.candidateId}:${input.partnerOrganizationId}`
          ]);
          const activeInvitation = await client.query(
            `SELECT i.id FROM opportunity_partner_invitations i
              JOIN LATERAL (
                SELECT action FROM opportunity_partner_invitation_events
                 WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
              ) latest ON true
             WHERE i.candidate_owner_organization_id = $1 AND i.candidate_id = $2
               AND i.partner_organization_id = $3
               AND ((latest.action = 'accepted' OR latest.action = 'sent') AND i.expires_at > now())
             LIMIT 1`,
            [organizationId, input.candidateId, input.partnerOrganizationId]
          );
          if (activeInvitation.rows[0]) {
            const error = new Error("opportunity_partner_invitation_already_active");
            error.code = "OPPORTUNITY_PARTNER_INVITATION_ALREADY_ACTIVE";
            throw error;
          }
          const profileFingerprint = createHash("sha256").update(canonicalJson(profile.rows[0])).digest("hex");
          await client.query(
            `INSERT INTO opportunity_partner_invitations
              (id, candidate_owner_organization_id, candidate_id, candidate_version,
               candidate_snapshot_sha256, partner_organization_id, partner_profile_fingerprint, partner_profile_updated_at,
               scope_snapshot, due_diligence_snapshot, invitation_message, expires_at,
               invited_by, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
            [invitationId, organizationId, input.candidateId, row.version, row.snapshot_sha256,
              input.partnerOrganizationId, profileFingerprint, profile.rows[0].profile_updated_at,
              JSON.stringify(input.scopeSnapshot), JSON.stringify(input.dueDiligenceSnapshot),
              payload.message, payload.expiresAt, principalId, idempotencyKey, fingerprint, requestId]
          );
          await client.query(
            `INSERT INTO opportunity_partner_invitation_events
              (invitation_id, actor_organization_id, actor_principal_id, action,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,'sent',$4,$5,$6)`,
            [invitationId, organizationId, principalId, randomUUID(), fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "opportunity_candidate.partner_invitation_sent",
            resourceType: "opportunity_partner_invitation", resourceId: invitationId, requestId,
            payload: { candidateId: input.candidateId, candidateVersion: row.version,
              partnerOrganizationId: input.partnerOrganizationId, expiresAt: payload.expiresAt,
              partnerProfileFingerprint: profileFingerprint }
          });
          return this.getOpportunityPartnerInvitation(client, invitationId, false);
        });
      }


      async getOpportunityPartnerInvitation(client, invitationId, replayed = false) {
        const result = await client.query(
          `SELECT i.id, i.candidate_owner_organization_id, i.candidate_id,
                  i.candidate_version, i.candidate_snapshot_sha256,
                  i.partner_organization_id, i.partner_profile_fingerprint,
                  i.partner_profile_updated_at, i.invited_by,
                  i.scope_snapshot, i.due_diligence_snapshot, i.invitation_message,
                  i.expires_at, i.created_at, latest.action AS latest_action,
                  latest.response_snapshot, latest.created_at AS latest_event_at,
                  CASE WHEN latest.action = 'sent' AND i.expires_at <= now() THEN 'expired'
                       WHEN latest.action = 'sent' THEN 'awaiting_partner_response'
                       WHEN latest.action = 'accepted' AND i.expires_at <= now() THEN 'expired_pending_owner_confirmation'
                       WHEN latest.action = 'accepted' THEN 'awaiting_owner_confirmation'
                       ELSE latest.action END AS status
             FROM opportunity_partner_invitations i
             LEFT JOIN LATERAL (
               SELECT action, response_snapshot, created_at FROM opportunity_partner_invitation_events
                WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
             ) latest ON true
            WHERE i.id = $1
              AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
                OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
                OR current_setting('app.organization_id', true) IS NULL)`,
          [invitationId]
        );
        return result.rows[0] ? { ...result.rows[0], replayed } : null;
      }


      async listOpportunityPartnerInvitations(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "read", async client => {
          const result = await client.query(
            `SELECT i.id, i.candidate_owner_organization_id, i.candidate_id,
                    i.candidate_version, i.candidate_snapshot_sha256,
                    i.partner_organization_id, i.partner_profile_fingerprint,
                    i.scope_snapshot, i.due_diligence_snapshot, i.invitation_message,
                    i.expires_at, i.created_at, latest.action AS latest_action,
                    latest.response_snapshot,
                    CASE WHEN latest.action = 'sent' AND i.expires_at <= now() THEN 'expired'
                         WHEN latest.action = 'sent' THEN 'awaiting_partner_response'
                         WHEN latest.action = 'accepted' AND i.expires_at <= now() THEN 'expired_pending_owner_confirmation'
                         WHEN latest.action = 'accepted' THEN 'awaiting_owner_confirmation'
                         ELSE latest.action END AS status
               FROM opportunity_partner_invitations i
               LEFT JOIN LATERAL (
                 SELECT action, response_snapshot FROM opportunity_partner_invitation_events
                  WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE i.candidate_owner_organization_id = $1 OR i.partner_organization_id = $1
              ORDER BY i.created_at DESC, i.id LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          return { data: result.rows, limit: safeLimit, offset: safeOffset };
        });
      }


      async transitionOpportunityPartnerInvitation(principalId, organizationId, invitationId, action, input, idempotencyKey, requestId = null) {
        assertUuid(invitationId, "partner invitation");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["accepted", "declined", "confirmed", "withdrawn"].includes(action)) {
          throw new TypeError("Unsupported partner invitation transition");
        }
        const responseSnapshot = input?.responseSnapshot && typeof input.responseSnapshot === "object"
          && !Array.isArray(input.responseSnapshot) ? input.responseSnapshot : {};
        const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
        if (reason !== null && (reason.length < 3 || reason.length > 1000)) {
          throw new TypeError("Invitation transition reason must be 3–1000 characters");
        }
        if (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(responseSnapshot.conflictStatus)
          || (responseSnapshot.conflictStatus === "mitigated"
            && (typeof responseSnapshot.mitigationPlan !== "string" || responseSnapshot.mitigationPlan.trim().length < 20
              || responseSnapshot.mitigationPlan.length > 2000)))) {
          throw new TypeError("Partner acceptance requires an explicit conflict declaration and, when mitigated, a mitigation plan");
        }
        const payload = { invitationId, action, reason, responseSnapshot };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation-transition:${invitationId}:${idempotencyKey}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM opportunity_partner_invitation_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("opportunity_partner_invitation_idempotency_key_reused");
              error.code = "OPPORTUNITY_PARTNER_INVITATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerInvitation(client, invitationId, true);
          }
          const result = await client.query(
            `INSERT INTO opportunity_partner_invitation_events
              (invitation_id, actor_organization_id, actor_principal_id, action,
               reason, response_snapshot, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
             RETURNING id, action, created_at`,
            [invitationId, organizationId, principalId, action, reason,
              JSON.stringify(responseSnapshot), idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: `opportunity_partner_invitation.${action}`,
            resourceType: "opportunity_partner_invitation", resourceId: invitationId, requestId,
            payload: { eventId: result.rows[0].id, reason,
              conflictStatus: responseSnapshot.conflictStatus ?? null }
          });
          return { ...result.rows[0], replayed: false };
        });
      }

  }
  for (const name of Object.getOwnPropertyNames(PartnerRepositoryMethods.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(PostgresStore.prototype, name,
      Object.getOwnPropertyDescriptor(PartnerRepositoryMethods.prototype, name));
  }
}
