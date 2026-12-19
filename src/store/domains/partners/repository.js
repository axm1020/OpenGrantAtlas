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
