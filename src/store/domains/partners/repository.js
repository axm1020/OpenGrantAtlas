import { createHash, randomUUID } from "node:crypto";

export function attachPartnerRepository(PostgresStore, { assertUuid, appendAuditEvent, canonicalJson }) {
  class PartnerRepository extends PostgresStore {
      async listPartnerProfileVerificationHistory(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `SELECT id, organization_id, reviewer_principal_id, decision,
                    profile_fingerprint, note, request_id, created_at
               FROM partner_profile_verification_events
              WHERE organization_id = $1
              ORDER BY created_at DESC, id DESC
              LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          return result.rows;
        });
      }

      async getPartnerProfile(principalId, organizationId) {
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `SELECT organization_id, public_name, legal_name, website_url, sectors,
                    geographies, capabilities, network_visibility, verification_status,
                    evidence, created_by, updated_by, created_at, updated_at
               FROM partner_profiles WHERE organization_id = $1`,
            [organizationId]
          );
          return result.rows[0] ?? null;
        });
      }

      async upsertPartnerProfile(principalId, organizationId, input, requestId = null) {
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `INSERT INTO partner_profiles
              (organization_id, public_name, legal_name, website_url, sectors, geographies,
               capabilities, network_visibility, evidence, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$10)
             ON CONFLICT (organization_id) DO UPDATE SET
               public_name = EXCLUDED.public_name, legal_name = EXCLUDED.legal_name,
               website_url = EXCLUDED.website_url, sectors = EXCLUDED.sectors,
               geographies = EXCLUDED.geographies, capabilities = EXCLUDED.capabilities,
               network_visibility = EXCLUDED.network_visibility, evidence = EXCLUDED.evidence,
               updated_by = EXCLUDED.updated_by, updated_at = now()
             RETURNING organization_id, public_name, legal_name, website_url, sectors,
                       geographies, capabilities, network_visibility, verification_status,
                       evidence, created_by, updated_by, created_at, updated_at`,
            [organizationId, input.publicName, input.legalName, input.websiteUrl,
              input.sectors, input.geographies, input.capabilities, input.networkVisibility,
              JSON.stringify(input.evidence), principalId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.profile.updated",
            resourceType: "partner_profile", resourceId: organizationId, requestId,
            payload: { networkVisibility: input.networkVisibility, evidenceCount: input.evidence.length,
              requestFingerprint: fingerprint }
          });
          return result.rows[0];
        });
      }

      async listDiscoverablePartnerProfiles(principalId, organizationId, { limit = 50, offset = 0, sector = "", geography = "", capability = "" } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "read", async client => {
          const result = await client.query(
            `SELECT organization_id, public_name, website_url, sectors,
                    geographies, capabilities, verification_status, updated_at
               FROM partner_directory_public
              WHERE true
                AND verification_status = 'verified'
                AND ($1 = '' OR $1 = ANY(sectors))
                AND ($2 = '' OR $2 = ANY(geographies))
                AND ($3 = '' OR $3 = ANY(capabilities))
              ORDER BY public_name, organization_id
              LIMIT $4 OFFSET $5`,
            [sector, geography, capability, safeLimit, safeOffset]
          );
          return { data: result.rows, limit: safeLimit, offset: safeOffset };
        });
      }

      async declarePartnerCapacity(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(idempotencyKey, "idempotency key");
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        const declarationId = randomUUID();
        return this.withTenant(principalId, organizationId, "administer", async client => {
          if (input.shareWithNetwork) {
            const verifiedProfile = await client.query(
              `SELECT 1 FROM partner_profiles
                WHERE organization_id = $1 AND network_visibility = 'discoverable'
                  AND verification_status = 'verified'
                  AND $2 = ANY(capabilities) AND $3 = ANY(sectors)
                  AND ($4 = ANY(geographies) OR 'GLOBAL' = ANY(geographies))`,
              [organizationId, input.capability, input.sector, input.geography]
            );
            if (!verifiedProfile.rows[0]) {
              const error = new Error("partner_capacity_network_sharing_requires_verified_profile");
              error.code = "PARTNER_CAPACITY_NETWORK_SHARING_REQUIRES_VERIFIED_PROFILE";
              throw error;
            }
          }
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity:${organizationId}:${idempotencyKey}`
          ]);
          const prior = await client.query(
            "SELECT id, declaration_id, request_fingerprint FROM partner_capacity_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            const replay = await client.query(
              "SELECT * FROM partner_capacity_events WHERE id = $1",
              [prior.rows[0].id]
            );
            return { ...replay.rows[0], replayed: true };
          }
          const inserted = await client.query(
            `INSERT INTO partner_capacity_events
              (declaration_id, organization_id, action, capability, sector, geography,
               capacity_quantity, capacity_unit, window_start, window_end, share_with_network,
               actor_principal_id, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,'declared',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             RETURNING *`,
            [declarationId, organizationId, input.capability, input.sector, input.geography,
              input.capacityQuantity, input.capacityUnit, input.windowStart, input.windowEnd,
              input.shareWithNetwork, principalId, idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.capacity_declared",
            resourceType: "partner_capacity_declaration", resourceId: declarationId, requestId,
            payload: { capability: input.capability, sector: input.sector, geography: input.geography,
              capacityQuantity: input.capacityQuantity, capacityUnit: input.capacityUnit,
              windowStart: input.windowStart, windowEnd: input.windowEnd,
              shareWithNetwork: input.shareWithNetwork }
          });
          return { ...event, replayed: false };
        });
      }

      async withdrawPartnerCapacity(principalId, organizationId, declarationId, reason, idempotencyKey, requestId = null) {
        assertUuid(declarationId, "capacity declaration");
        assertUuid(idempotencyKey, "idempotency key");
        const input = { declarationId, reason: reason.trim() };
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity:${organizationId}:${declarationId}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM partner_capacity_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            const replay = await client.query("SELECT * FROM partner_capacity_events WHERE id = $1", [prior.rows[0].id]);
            return { ...replay.rows[0], replayed: true };
          }
          const latest = await client.query(
            `SELECT DISTINCT ON (declaration_id) *
               FROM partner_capacity_events
              WHERE declaration_id = $1 AND organization_id = $2
              ORDER BY declaration_id, created_at DESC, id DESC`,
            [declarationId, organizationId]
          );
          const current = latest.rows[0];
          if (!current) {
            const error = new Error("partner_capacity_declaration_not_found");
            error.code = "PARTNER_CAPACITY_DECLARATION_NOT_FOUND";
            throw error;
          }
          if (current.action !== "declared") {
            const error = new Error("partner_capacity_already_withdrawn");
            error.code = "PARTNER_CAPACITY_ALREADY_WITHDRAWN";
            throw error;
          }
          const inserted = await client.query(
            `INSERT INTO partner_capacity_events
              (declaration_id, organization_id, action, capability, sector, geography,
               capacity_quantity, capacity_unit, window_start, window_end, share_with_network,
               actor_principal_id, withdrawal_reason, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,'withdrawn',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             RETURNING *`,
            [declarationId, organizationId, current.capability, current.sector, current.geography,
              current.capacity_quantity, current.capacity_unit, current.window_start, current.window_end,
              current.share_with_network, principalId, input.reason, idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.capacity_withdrawn",
            resourceType: "partner_capacity_declaration", resourceId: declarationId, requestId,
            payload: { reason: input.reason }
          });
          return { ...event, replayed: false };
        });
      }

      async listPartnerCapacity(principalId, organizationId, { limit = 50, offset = 0, includeHistory = false } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `WITH latest AS (
               SELECT DISTINCT ON (declaration_id) *
                 FROM partner_capacity_events
                WHERE organization_id = $1
                ORDER BY declaration_id, created_at DESC, id DESC
             )
             SELECT id, declaration_id, organization_id, action, capability, sector, geography,
                    capacity_quantity, capacity_unit, window_start, window_end,
                    share_with_network, actor_principal_id, withdrawal_reason, created_at,
                    (action = 'declared' AND window_end > now() AND window_start <= now()) AS currently_available
               FROM latest
              ORDER BY window_start, declaration_id
              LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          if (!includeHistory) return { data: result.rows, limit: safeLimit, offset: safeOffset };
          const history = await client.query(
            `SELECT id, declaration_id, action, capability, sector, geography,
                    capacity_quantity, capacity_unit, window_start, window_end,
                    share_with_network, withdrawal_reason, created_at
               FROM partner_capacity_events
              WHERE organization_id = $1
              ORDER BY created_at DESC, id DESC
              LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          return { data: result.rows, history: history.rows, limit: safeLimit, offset: safeOffset };
        });
      }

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

      async createOpportunityPartnerScopeProposal(principalId, organizationId, invitationId, input, idempotencyKey, requestId = null) {
        assertUuid(invitationId, "partner invitation");
        assertUuid(idempotencyKey, "idempotency key");
        const expiresAt = Date.parse(input?.expiresAt);
        if (!input || !input.scopeSnapshot || typeof input.scopeSnapshot !== "object"
          || Array.isArray(input.scopeSnapshot)
          || Buffer.byteLength(canonicalJson(input.scopeSnapshot), "utf8") > 20_000
          || typeof input.rationale !== "string" || input.rationale.trim().length < 20
          || input.rationale.trim().length > 2_000
          || !Number.isFinite(expiresAt)) {
          throw new TypeError("A bounded scope object, rationale, and valid proposal expiry are required");
        }
        const payload = {
          invitationId, scopeSnapshot: input.scopeSnapshot,
          rationale: input.rationale.trim(), expiresAt: new Date(expiresAt).toISOString()
        };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation:${invitationId}`
          ]);
          const prior = await client.query(
            `SELECT p.id, p.request_fingerprint
               FROM opportunity_partner_scope_proposals p
              WHERE p.idempotency_key = $1
              UNION ALL
             SELECT e.proposal_id AS id, e.request_fingerprint
               FROM opportunity_partner_scope_proposal_events e
              WHERE e.idempotency_key = $1
              LIMIT 1`,
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_scope_proposal_idempotency_key_reused");
              error.code = "PARTNER_SCOPE_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerScopeProposal(client, prior.rows[0].id, true);
          }
          const invitation = await this.getOpportunityPartnerInvitation(client, invitationId);
          if (!invitation) {
            const error = new Error("partner_invitation_not_found");
            error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
            throw error;
          }
          if (!["confirmed"].includes(invitation.latest_action)) {
            const error = new Error("partner_scope_negotiation_not_confirmed");
            error.code = "PARTNER_SCOPE_NEGOTIATION_NOT_ACTIVE";
            throw error;
          }
          const latestProposal = await client.query(
            `SELECT p.id, p.proposer_organization_id, latest.action, latest.actor_organization_id
               FROM opportunity_partner_scope_proposals p
               LEFT JOIN LATERAL (
                 SELECT action, actor_organization_id FROM opportunity_partner_scope_proposal_events
                  WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE p.invitation_id = $1
              ORDER BY p.proposal_version DESC LIMIT 1`,
            [invitationId]
          );
          if (latestProposal.rows[0]) {
            if (latestProposal.rows[0].action !== "countered"
              || latestProposal.rows[0].actor_organization_id !== organizationId) {
              const error = new Error("partner_scope_counterproposal_required");
              error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
              throw error;
            }
          }
          const versionResult = await client.query(
            "SELECT COALESCE(max(proposal_version), 0)::int + 1 AS next_version FROM opportunity_partner_scope_proposals WHERE invitation_id = $1",
            [invitationId]
          );
          const proposalVersion = versionResult.rows[0].next_version;
          const proposalId = randomUUID();
          const proposal = await client.query(
            `INSERT INTO opportunity_partner_scope_proposals
              (id, invitation_id, proposal_version, proposer_organization_id,
               proposer_principal_id, scope_snapshot, rationale, expires_at,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
             RETURNING *`,
            [proposalId, invitationId, proposalVersion, organizationId, principalId,
              JSON.stringify(input.scopeSnapshot), payload.rationale, payload.expiresAt,
              idempotencyKey, fingerprint, requestId]
          );
          await client.query(
            `INSERT INTO opportunity_partner_scope_proposal_events
              (proposal_id, invitation_id, actor_organization_id, actor_principal_id,
               action, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,'submitted',$5,$6,$7)`,
            [proposalId, invitationId, organizationId, principalId, randomUUID(), fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "opportunity_partner_scope.proposal_submitted",
            resourceType: "opportunity_partner_scope_proposal", resourceId: proposalId, requestId,
            payload: { invitationId, proposalVersion, expiresAt: payload.expiresAt }
          });
          return this.getOpportunityPartnerScopeProposal(client, proposal.rows[0].id, false);
        });
      }

      async transitionOpportunityPartnerScopeProposal(principalId, organizationId, proposalId, action, input, idempotencyKey, requestId = null) {
        assertUuid(proposalId, "partner scope proposal");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["countered", "accepted", "declined", "withdrawn"].includes(action)) {
          throw new TypeError("Unsupported partner scope proposal transition");
        }
        const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
        const responseSnapshot = input?.responseSnapshot && typeof input.responseSnapshot === "object"
          && !Array.isArray(input.responseSnapshot) ? input.responseSnapshot : {};
        if (reason !== null && (reason.length < 3 || reason.length > 1_000)) {
          throw new TypeError("Proposal transition reason must be between 3 and 1,000 characters");
        }
        if (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(responseSnapshot.conflictStatus)
          || (responseSnapshot.conflictStatus === "mitigated"
            && (typeof responseSnapshot.mitigationPlan !== "string"
              || responseSnapshot.mitigationPlan.trim().length < 20
              || responseSnapshot.mitigationPlan.length > 2_000)))) {
          throw new TypeError("Proposal acceptance requires an explicit conflict declaration");
        }
        const payload = { proposalId, action, reason, responseSnapshot };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const proposalResult = await client.query(
            "SELECT id, invitation_id, proposal_version, proposer_organization_id FROM opportunity_partner_scope_proposals WHERE id = $1",
            [proposalId]
          );
          const proposal = proposalResult.rows[0];
          if (!proposal) {
            const error = new Error("partner_scope_proposal_not_found");
            error.code = "PARTNER_SCOPE_PROPOSAL_NOT_FOUND";
            throw error;
          }
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation:${proposal.invitation_id}`
          ]);
          const invitationState = await this.getOpportunityPartnerInvitation(client, proposal.invitation_id);
          if (!invitationState || invitationState.latest_action !== "confirmed"
            || new Date(invitationState.expires_at).getTime() <= Date.now()) {
            const error = new Error("partner_scope_negotiation_not_active");
            error.code = "PARTNER_SCOPE_NEGOTIATION_NOT_ACTIVE";
            throw error;
          }
          const [previousOrg, previousActor] = await Promise.all([
            client.query("SELECT current_setting('app.organization_id', true) AS value"),
            client.query("SELECT current_setting('app.principal_id', true) AS value")
          ]);
          let state;
          try {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              invitationState.candidate_owner_organization_id, invitationState.invited_by
            ]);
            const candidateState = await client.query(
              `SELECT c.lifecycle_state, c.version,
                      p.verification_status, p.updated_at::text AS profile_updated_at,
                      i.partner_profile_updated_at, i.candidate_owner_organization_id,
                      i.candidate_id, i.candidate_version, i.invited_by
                 FROM opportunity_partner_invitations i
                 JOIN funding_program_concepts c ON c.organization_id = i.candidate_owner_organization_id AND c.id = i.candidate_id
                 JOIN partner_directory_public p ON p.organization_id = i.partner_organization_id
                WHERE i.id = $1`,
              [proposal.invitation_id]
            );
            state = candidateState.rows[0];
          } finally {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
            ]);
          }
          if (!state || state.lifecycle_state !== "approved" || state.version !== state.candidate_version
            || state.verification_status !== "verified" || state.profile_updated_at !== state.partner_profile_updated_at) {
            const error = new Error("partner_scope_candidate_or_partner_snapshot_stale");
            error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
            throw error;
          }
          let approval;
          try {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              state.candidate_owner_organization_id, state.invited_by
            ]);
            approval = await client.query(
              "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
              [state.candidate_owner_organization_id, state.candidate_id, state.candidate_version]
            );
          } finally {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
            ]);
          }
          if (!approval.rows[0] || approval.rows[0].total_originators < 1
            || approval.rows[0].total_originators !== approval.rows[0].approved_originators
            || approval.rows[0].source_access_valid !== true) {
            const error = new Error("partner_scope_candidate_source_access_stale");
            error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
            throw error;
          }
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM opportunity_partner_scope_proposal_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_scope_proposal_idempotency_key_reused");
              error.code = "PARTNER_SCOPE_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerScopeProposal(client, proposalId, true);
          }
          const result = await client.query(
            `INSERT INTO opportunity_partner_scope_proposal_events
              (proposal_id, invitation_id, actor_organization_id, actor_principal_id,
               action, reason, response_snapshot, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
             RETURNING id, action, created_at`,
            [proposalId, proposal.invitation_id, organizationId, principalId,
              action, reason, JSON.stringify(responseSnapshot), idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: `opportunity_partner_scope.${action}`,
            resourceType: "opportunity_partner_scope_proposal", resourceId: proposalId, requestId,
            payload: { eventId: result.rows[0].id, invitationId: proposal.invitation_id,
              proposalVersion: proposal.proposal_version, reason,
              conflictStatus: responseSnapshot.conflictStatus ?? null }
          });
          return this.getOpportunityPartnerScopeProposal(client, proposalId, false);
        });
      }

      async getOpportunityPartnerScopeProposal(client, proposalId, replayed = false) {
        const result = await client.query(
          `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
                  p.scope_snapshot, p.rationale, p.expires_at, p.created_at,
                  latest.action AS latest_action, latest.actor_organization_id AS latest_actor_organization_id,
                  latest.reason AS latest_reason, latest.response_snapshot, latest.created_at AS latest_event_at
             FROM opportunity_partner_scope_proposals p
             LEFT JOIN LATERAL (
               SELECT action, actor_organization_id, reason, response_snapshot, created_at
                 FROM opportunity_partner_scope_proposal_events
                WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
             ) latest ON true
            WHERE p.id = $1`,
          [proposalId]
        );
        return result.rows[0] ? { ...result.rows[0], replayed } : null;
      }

      async listOpportunityPartnerScopeProposals(principalId, organizationId, invitationId) {
        assertUuid(invitationId, "partner invitation");
        return this.withTenant(principalId, organizationId, "read", async client => {
          const invitation = await this.getOpportunityPartnerInvitation(client, invitationId);
          if (!invitation) {
            const error = new Error("partner_invitation_not_found");
            error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
            throw error;
          }
          const result = await client.query(
            `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
                    p.scope_snapshot, p.rationale, p.expires_at, p.created_at,
                    latest.action AS latest_action, latest.actor_organization_id AS latest_actor_organization_id,
                    latest.reason AS latest_reason, latest.response_snapshot,
                    latest.created_at AS latest_event_at
               FROM opportunity_partner_scope_proposals p
               LEFT JOIN LATERAL (
                 SELECT action, actor_organization_id, reason, response_snapshot, created_at
                   FROM opportunity_partner_scope_proposal_events
                  WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE p.invitation_id = $1
              ORDER BY p.proposal_version ASC`,
            [invitationId]
          );
          return { data: result.rows };
        });
      }

      async createOpportunityPartnerScopeAgreement(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(input?.invitationId, "partner invitation");
        assertUuid(input?.proposalId, "accepted scope proposal");
        assertUuid(idempotencyKey, "idempotency key");
        const payload = {
          invitationId: input.invitationId, proposalId: input.proposalId
        };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation:${input.invitationId}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM opportunity_partner_scope_agreements WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
            [organizationId, idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("coalition_agreement_idempotency_key_reused");
              error.code = "COALITION_AGREEMENT_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerScopeAgreement(client, prior.rows[0].id, true);
          }
          const proposal = await client.query(
            `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
                    p.scope_snapshot, p.expires_at, latest.action AS latest_action
               FROM opportunity_partner_scope_proposals p
               LEFT JOIN LATERAL (
                 SELECT action FROM opportunity_partner_scope_proposal_events
                  WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE p.id = $1 AND p.invitation_id = $2`,
            [input.proposalId, input.invitationId]
          );
          if (!proposal.rows[0] || proposal.rows[0].latest_action !== "accepted"
            || new Date(proposal.rows[0].expires_at).getTime() <= Date.now()) {
            const error = new Error("coalition_agreement_requires_accepted_final_scope");
            error.code = "COALITION_AGREEMENT_SCOPE_NOT_ACCEPTED";
            throw error;
          }
          const [invitation, proposalContext] = await Promise.all([
            this.getOpportunityPartnerInvitation(client, input.invitationId),
            client.query(
              `SELECT i.candidate_owner_organization_id, i.partner_organization_id,
                      i.candidate_id, i.candidate_version, i.candidate_snapshot_sha256,
                      i.partner_profile_updated_at, i.expires_at, latest.action AS latest_invitation_action
                 FROM opportunity_partner_invitations i
                 LEFT JOIN LATERAL (
                   SELECT action FROM opportunity_partner_invitation_events
                    WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
                 ) latest ON true
                WHERE i.id = $1 AND (i.candidate_owner_organization_id = $2 OR i.partner_organization_id = $2)`,
              [input.invitationId, organizationId]
            )
          ]);
          const context = proposalContext.rows[0];
          if (!context || !invitation || invitation.latest_action !== "confirmed"
            || context.latest_invitation_action !== "confirmed"
            || new Date(context.expires_at).getTime() <= Date.now()
            || organizationId !== context.candidate_owner_organization_id) {
            const error = new Error("partner_invitation_not_found_or_expired_or_originator_only");
            error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
            throw error;
          }
          const previousOrg = await client.query("SELECT current_setting('app.organization_id', true) AS value");
          const previousActor = await client.query("SELECT current_setting('app.principal_id', true) AS value");
          let candidateState;
          try {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              context.candidate_owner_organization_id, principalId
            ]);
            candidateState = await client.query(
              `SELECT c.version, c.lifecycle_state, r.snapshot_sha256,
                      approval.total_originators, approval.approved_originators,
                      approval.source_access_valid
                 FROM funding_program_concepts c
                 JOIN funding_program_concept_revisions r
                   ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
                 CROSS JOIN LATERAL get_funding_program_concept_approval_summary(c.organization_id,c.id,c.version) approval
                WHERE c.organization_id = $1 AND c.id = $2`,
              [context.candidate_owner_organization_id, context.candidate_id]
            );
          } finally {
            await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
              previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
            ]);
          }
          const state = candidateState.rows[0];
          if (!state || state.lifecycle_state !== "approved" || state.version !== context.candidate_version
            || state.snapshot_sha256 !== context.candidate_snapshot_sha256
            || state.total_originators < 1 || state.total_originators !== state.approved_originators
            || state.source_access_valid !== true) {
            const error = new Error("coalition_agreement_candidate_approval_or_source_access_stale");
            error.code = "COALITION_AGREEMENT_PRECONDITION_CONFLICT";
            throw error;
          }
          const agreementId = randomUUID();
          const agreement = await client.query(
            `INSERT INTO opportunity_partner_scope_agreements
              (id, invitation_id, proposal_id, candidate_owner_organization_id, partner_organization_id,
               candidate_id, candidate_version, candidate_snapshot_sha256, scope_snapshot,
               accepted_proposal_version, created_by, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14)
             RETURNING *`,
            [agreementId, input.invitationId, input.proposalId, organizationId,
              context.partner_organization_id, context.candidate_id,
              context.candidate_version, context.candidate_snapshot_sha256,
              JSON.stringify(proposal.rows[0].scope_snapshot), proposal.rows[0].proposal_version,
              principalId, idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "opportunity_partner_scope.agreement_created",
            resourceType: "opportunity_partner_scope_agreement", resourceId: agreementId, requestId,
            payload: { invitationId: input.invitationId, proposalId: input.proposalId,
              partnerOrganizationId: invitation.partner_organization_id,
              candidateId: context.candidate_id, candidateVersion: context.candidate_version }
          });
          return { ...(await this.getOpportunityPartnerScopeAgreement(client, agreementId)), created: true };
        });
      }

      async getOpportunityPartnerScopeAgreement(client, agreementId, replayed = false) {
        const result = await client.query(
          `SELECT a.*,
                  (SELECT count(DISTINCT e.actor_organization_id)::int
                     FROM opportunity_partner_scope_agreement_events e
                    WHERE e.agreement_id = a.id
                      AND e.action IN ('originator_approved','partner_approved')) AS approved_parties,
                  (SELECT count(*)::int FROM opportunity_partner_scope_agreement_events e
                    WHERE e.agreement_id = a.id AND e.action = 'revoked') AS revocation_events
             FROM opportunity_partner_scope_agreements a WHERE a.id = $1`,
          [agreementId]
        );
        return result.rows[0] ? { ...result.rows[0], replayed } : null;
      }

      async transitionOpportunityPartnerScopeAgreement(principalId, organizationId, agreementId, action, input, idempotencyKey, requestId = null) {
        assertUuid(agreementId, "coalition scope agreement");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["originator_approved", "partner_approved", "revoked"].includes(action)) {
          throw new TypeError("Unsupported coalition scope agreement transition");
        }
        const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
        if (reason !== null && (reason.length < 3 || reason.length > 1_000)) {
          throw new TypeError("Agreement transition reason must be between 3 and 1,000 characters");
        }
        const payload = { agreementId, action, reason };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const agreementResult = await client.query(
            "SELECT id, invitation_id, candidate_owner_organization_id, partner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256, scope_snapshot, proposal_id FROM opportunity_partner_scope_agreements WHERE id = $1",
            [agreementId]
          );
          const agreement = agreementResult.rows[0];
          if (!agreement) {
            const error = new Error("coalition_agreement_not_found");
            error.code = "COALITION_AGREEMENT_NOT_FOUND";
            throw error;
          }
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `opportunity-partner-invitation:${agreement.invitation_id}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM opportunity_partner_scope_agreement_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("coalition_agreement_idempotency_key_reused");
              error.code = "COALITION_AGREEMENT_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getOpportunityPartnerScopeAgreement(client, agreementId, true);
          }
          const result = await client.query(
            `INSERT INTO opportunity_partner_scope_agreement_events
              (agreement_id, invitation_id, actor_organization_id, actor_principal_id,
               action, reason, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             RETURNING id, action, created_at`,
            [agreementId, agreement.invitation_id, organizationId, principalId,
              action, reason, idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: `opportunity_partner_scope.${action}`,
            resourceType: "opportunity_partner_scope_agreement", resourceId: agreementId, requestId,
            payload: { eventId: result.rows[0].id, invitationId: agreement.invitation_id, reason }
          });
          const agreementState = await this.getOpportunityPartnerScopeAgreement(client, agreementId);
          if (action === "partner_approved" && agreementState.approved_parties === 2
            && agreementState.revocation_events === 0) {
            await this.createCoalitionExecutionWorkspaceFromAgreement(client, principalId, organizationId, agreement, requestId);
          }
          return agreementState;
        });
      }


      async createPartnerCapacityReservation(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(input.declarationId, "capacity declaration");
        assertUuid(input.providerOrganizationId, "provider organization");
        assertUuid(idempotencyKey, "idempotency key");
        if (input.providerOrganizationId === organizationId) throw new TypeError("A different provider organization is required");
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity-reservation-idempotency:${idempotencyKey}`
          ]);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity:${input.providerOrganizationId}:${input.declarationId}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM partner_capacity_reservations WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_reservation_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_RESERVATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getPartnerCapacityReservation(client, prior.rows[0].id, true);
          }
          const declaration = await client.query(
            `SELECT declaration_id, organization_id, capacity_quantity, capacity_unit,
                    window_start, window_end
               FROM partner_capacity_directory_public
              WHERE declaration_id = $1 AND organization_id = $2`,
            [input.declarationId, input.providerOrganizationId]
          );
          const supply = declaration.rows[0];
          if (!supply) {
            const error = new Error("partner_capacity_reservation_declaration_not_found");
            error.code = "PARTNER_CAPACITY_RESERVATION_DECLARATION_NOT_FOUND";
            throw error;
          }
          const reservationId = randomUUID();
          const created = await client.query(
            `INSERT INTO partner_capacity_reservations
              (id, declaration_id, provider_organization_id, requester_organization_id,
               quantity, capacity_unit, window_start, window_end, expires_at, created_by,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             RETURNING id`,
            [reservationId, input.declarationId, input.providerOrganizationId, organizationId,
              input.quantity, input.capacityUnit, input.windowStart, input.windowEnd,
              input.expiresAt, principalId, idempotencyKey, fingerprint, requestId]
          );
          const eventKey = randomUUID();
          const eventFingerprint = createHash("sha256").update(canonicalJson({
            reservationId, action: "requested"
          })).digest("hex");
          await client.query(
            `INSERT INTO partner_capacity_reservation_events
              (reservation_id, provider_organization_id, requester_organization_id,
               actor_organization_id, actor_principal_id, action, idempotency_key,
               request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,'requested',$6,$7,$8)`,
            [reservationId, input.providerOrganizationId, organizationId,
              organizationId, principalId, eventKey, eventFingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.capacity_reservation_requested",
            resourceType: "partner_capacity_reservation", resourceId: reservationId, requestId,
            payload: { declarationId: input.declarationId, providerOrganizationId: input.providerOrganizationId,
              quantity: input.quantity, capacityUnit: input.capacityUnit,
              windowStart: input.windowStart, windowEnd: input.windowEnd, expiresAt: input.expiresAt }
          });
          return this.getPartnerCapacityReservation(client, reservationId, false);
        });
      }

      async transitionPartnerCapacityReservation(principalId, organizationId, reservationId, action, reason, idempotencyKey, requestId = null) {
        assertUuid(reservationId, "capacity reservation");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["provider_approved","requester_confirmed","declined","released","consumed","expired"].includes(action)) {
          throw new TypeError("Unsupported capacity reservation transition");
        }
        const normalizedReason = typeof reason === "string" ? reason.trim() : null;
        if (["declined","released","expired"].includes(action)
          && (!normalizedReason || normalizedReason.length < 3 || normalizedReason.length > 1000)) {
          throw new TypeError("A bounded reason is required for this reservation transition");
        }
        const payload = { reservationId, action, reason: normalizedReason };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity-reservation-idempotency:${idempotencyKey}`
          ]);
          const reservation = await client.query(
            "SELECT * FROM partner_capacity_reservations WHERE id = $1",
            [reservationId]
          );
          if (!reservation.rows[0]) {
            const error = new Error("partner_capacity_reservation_not_found");
            error.code = "PARTNER_CAPACITY_RESERVATION_NOT_FOUND";
            throw error;
          }
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM partner_capacity_reservation_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_reservation_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_RESERVATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getPartnerCapacityReservation(client, reservationId, true);
          }
          const inserted = await client.query(
            `INSERT INTO partner_capacity_reservation_events
              (reservation_id, provider_organization_id, requester_organization_id,
               actor_organization_id, actor_principal_id, action, reason,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id`,
            [reservationId, reservation.rows[0].provider_organization_id,
              reservation.rows[0].requester_organization_id, organizationId,
              principalId, action, normalizedReason, idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: `partner.capacity_reservation_${action}`,
            resourceType: "partner_capacity_reservation", resourceId: reservationId, requestId,
            payload: { eventId: inserted.rows[0].id, reason: normalizedReason }
          });
          return this.getPartnerCapacityReservation(client, reservationId, false);
        });
      }

      async getPartnerCapacityReservation(client, reservationId, replayed = false) {
        const result = await client.query(
          `SELECT r.id, r.declaration_id, r.provider_organization_id, r.requester_organization_id,
                  r.quantity, r.capacity_unit, r.window_start, r.window_end, r.expires_at,
                  r.created_by, r.created_at, latest.action AS latest_action,
                  latest.actor_organization_id AS latest_actor_organization_id,
                  latest.reason AS latest_reason, latest.created_at AS latest_event_at,
                  COALESCE((SELECT json_agg(json_build_object(
                    'id', e.id, 'action', e.action, 'actorOrganizationId', e.actor_organization_id,
                    'reason', e.reason, 'requestId', e.request_id, 'createdAt', e.created_at
                  ) ORDER BY e.created_at, e.id)
                    FROM partner_capacity_reservation_events e WHERE e.reservation_id = r.id), '[]'::json) AS events
             FROM partner_capacity_reservations r
             LEFT JOIN LATERAL (
               SELECT action, actor_organization_id, reason, created_at
                 FROM partner_capacity_reservation_events
                WHERE reservation_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
             ) latest ON true
            WHERE r.id = $1`,
          [reservationId]
        );
        return result.rows[0] ? { ...result.rows[0], replayed } : null;
      }

      async listPartnerCapacityReservations(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1000000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `SELECT r.id, r.declaration_id, r.provider_organization_id, r.requester_organization_id,
                    r.quantity, r.capacity_unit, r.window_start, r.window_end, r.expires_at,
                    r.created_at, latest.action AS latest_action,
                    latest.actor_organization_id AS latest_actor_organization_id,
                    latest.reason AS latest_reason, latest.created_at AS latest_event_at,
                    COALESCE((SELECT json_agg(json_build_object(
                      'id', e.id, 'action', e.action, 'actorOrganizationId', e.actor_organization_id,
                      'reason', e.reason, 'requestId', e.request_id, 'createdAt', e.created_at
                    ) ORDER BY e.created_at, e.id)
                      FROM partner_capacity_reservation_events e WHERE e.reservation_id = r.id), '[]'::json) AS events
               FROM partner_capacity_reservations r
               LEFT JOIN LATERAL (
                 SELECT action, actor_organization_id, reason, created_at
                   FROM partner_capacity_reservation_events
                  WHERE reservation_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE r.provider_organization_id = $1 OR r.requester_organization_id = $1
              ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          return { data: result.rows, limit: safeLimit, offset: safeOffset };
        });
      }


  }
  for (const name of Object.getOwnPropertyNames(PartnerRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(PartnerRepository.prototype, name)
    );
  }
}
