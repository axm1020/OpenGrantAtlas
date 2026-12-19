import { createHash } from "node:crypto";
import { canonicalJson } from "../../shared/audit-chain.js";

export function attachNeedRepository(PostgresStore, { assertUuid, appendAuditEvent }) {
  class NeedSharingConsentRepository extends PostgresStore {
      async createUnfundedNeed(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(idempotencyKey, "idempotency key");
        return this.withTenant(principalId, organizationId, "write", async client => {
          const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-submit:${organizationId}:${idempotencyKey}`
          ]);
          const prior = await client.query(
            `SELECT id, request_fingerprint FROM unfunded_needs
              WHERE organization_id = $1 AND idempotency_key = $2`,
            [organizationId, idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("need_idempotency_key_reused");
              error.code = "NEED_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            const replay = await client.query(
              `SELECT n.id, n.organization_id, n.created_by, n.title, n.problem_statement,
                      n.category, n.geographies, n.requested_capabilities, n.urgency,
                      n.beneficiary_estimate, n.budget_currency, n.budget_min, n.budget_max,
                      n.budget_basis, n.sharing_scope, n.status, n.created_at, n.updated_at,
                      COALESCE(jsonb_agg(jsonb_build_object(
                        'id', e.id, 'sourceUrl', e.source_url, 'contentHash', e.content_hash,
                        'sourceType', e.source_type, 'reviewStatus', e.review_status,
                        'observedAt', e.observed_at, 'createdAt', e.created_at
                      )) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS evidence
                 FROM unfunded_needs n LEFT JOIN need_evidence e
                   ON e.organization_id = n.organization_id AND e.need_id = n.id
                WHERE n.organization_id = $1 AND n.id = $2
                GROUP BY n.id`,
              [organizationId, prior.rows[0].id]
            );
            return { ...replay.rows[0], replayed: true };
          }

          const budget = input.budget;
          const inserted = await client.query(
            `INSERT INTO unfunded_needs
              (organization_id, created_by, idempotency_key, request_fingerprint,
               title, problem_statement, category, geographies, requested_capabilities,
               urgency, beneficiary_estimate, budget_currency, budget_min, budget_max,
               budget_basis, sharing_scope, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             RETURNING id, organization_id, created_by, title, problem_statement,
                       category, geographies, requested_capabilities, urgency,
                       beneficiary_estimate, budget_currency, budget_min, budget_max,
                       budget_basis, sharing_scope, status, created_at, updated_at`,
            [organizationId, principalId, idempotencyKey, fingerprint, input.title,
              input.problemStatement, input.category, input.geographies,
              input.requestedCapabilities, input.urgency, input.beneficiaryEstimate,
              budget?.currency ?? null, budget?.minimum ?? null, budget?.maximum ?? null,
              budget?.basis ?? null, input.sharingScope, input.status]
          );
          const need = inserted.rows[0];
          const evidence = [];
          for (const item of input.evidence) {
            const result = await client.query(
              `INSERT INTO need_evidence
                (organization_id, need_id, source_url, content_hash, source_type,
                 review_status, observed_at, submitted_by)
               VALUES ($1,$2,$3,$4,$5,'pending',$6,$7)
               ON CONFLICT (organization_id, need_id, source_url, content_hash) DO NOTHING
               RETURNING id, source_url, content_hash, source_type, review_status, observed_at, created_at`,
              [organizationId, need.id, item.sourceUrl, item.contentHash, item.sourceType,
                item.observedAt, principalId]
            );
            if (result.rows[0]) evidence.push(result.rows[0]);
          }
          await appendAuditEvent(client, {
            organizationId, principalId, action: "need.submitted",
            resourceType: "unfunded_need", resourceId: need.id, requestId,
            payload: {
              category: need.category,
              geographyCount: need.geographies.length,
              evidenceCount: evidence.length,
              sharingScope: need.sharing_scope,
              status: need.status
            }
          });
          return { ...need, evidence, replayed: false };
        });
      }

      async listUnfundedNeeds(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "read", async client => {
          const [page, total] = await Promise.all([
            client.query(
              `SELECT n.id, n.title, n.problem_statement, n.category, n.geographies,
                      n.requested_capabilities, n.urgency, n.beneficiary_estimate,
                      n.budget_currency, n.budget_min, n.budget_max, n.budget_basis,
                      n.sharing_scope, n.status, n.created_by, n.created_at, n.updated_at,
                      COALESCE(jsonb_agg(jsonb_build_object(
                        'id', e.id, 'sourceUrl', e.source_url, 'contentHash', e.content_hash,
                        'sourceType', e.source_type, 'reviewStatus', e.review_status,
                        'observedAt', e.observed_at, 'createdAt', e.created_at
                      )) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS evidence
                 FROM unfunded_needs n
                 LEFT JOIN need_evidence e
                   ON e.organization_id = n.organization_id AND e.need_id = n.id
                WHERE n.organization_id = $1
                GROUP BY n.id
                ORDER BY n.updated_at DESC, n.id ASC
                LIMIT $2 OFFSET $3`,
              [organizationId, safeLimit, safeOffset]
            ),
            client.query("SELECT count(*)::int AS count FROM unfunded_needs WHERE organization_id = $1", [organizationId])
          ]);
          const count = total.rows[0]?.count ?? 0;
          return { data: page.rows, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + page.rows.length < count };
        });
      }


      async grantNeedSharingConsent(principalId, organizationId, needId, input, idempotencyKey, requestId = null) {
        assertUuid(needId, "need");
        assertUuid(idempotencyKey, "idempotency key");
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Consent input must be an object");
        const sharingScope = input.sharingScope;
        if (!["consortium", "public"].includes(sharingScope)) throw new TypeError("Sharing scope must be consortium or public");
        const purpose = typeof input.purpose === "string" ? input.purpose.normalize("NFKC").trim() : "";
        if (purpose.length < 20 || purpose.length > 1000) throw new TypeError("Consent purpose must contain 20 to 1,000 characters");
        if (typeof input.expiresAt !== "string" || !Number.isFinite(Date.parse(input.expiresAt))) {
          throw new TypeError("A valid consent expiry timestamp is required");
        }
        const expiresAt = new Date(input.expiresAt);
        const now = Date.now();
        if (expiresAt.getTime() <= now || expiresAt.getTime() > now + 366 * 24 * 60 * 60 * 1000) {
          throw new TypeError("Consent expiry must be within the next 366 days");
        }
        if (sharingScope === "public" && input.audienceOrganizationIds !== undefined
          && (!Array.isArray(input.audienceOrganizationIds) || input.audienceOrganizationIds.length !== 0)) {
          throw new TypeError("Public consent cannot name a restricted audience");
        }
        const audienceOrganizationIds = sharingScope === "public" ? [] : input.audienceOrganizationIds;
        if (!Array.isArray(audienceOrganizationIds) || (sharingScope === "consortium" && (audienceOrganizationIds.length < 1 || audienceOrganizationIds.length > 50))) {
          throw new TypeError("Consortium consent requires 1 to 50 audience organization UUIDs");
        }
        for (const audienceId of audienceOrganizationIds) assertUuid(audienceId, "audience organization");
        const uniqueAudience = [...new Set(audienceOrganizationIds)].sort();
        if (uniqueAudience.length !== audienceOrganizationIds.length || uniqueAudience.includes(organizationId)) {
          throw new TypeError("Audience organizations must be unique and cannot include the source organization");
        }
        const payload = { needId, sharingScope, purpose, audienceOrganizationIds: uniqueAudience, expiresAt: expiresAt.toISOString() };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");

        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-sharing-consent:${organizationId}:${needId}:${sharingScope}`
          ]);
          const prior = await client.query(
            `SELECT id, request_fingerprint, action, sharing_scope, purpose, audience_organization_ids, expires_at
               FROM need_sharing_consent_events
              WHERE organization_id = $1 AND idempotency_key = $2`,
            [organizationId, idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint || prior.rows[0].action !== "granted") {
              const error = new Error("need_sharing_consent_idempotency_key_reused");
              error.code = "NEED_SHARING_CONSENT_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return { ...prior.rows[0], replayed: true };
          }
          const need = await client.query(
            "SELECT id, status FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
            [organizationId, needId]
          );
          if (!need.rows[0]) {
            const error = new Error("need_not_found");
            error.code = "NEED_NOT_FOUND";
            throw error;
          }
          if (need.rows[0].status !== "submitted") {
            const error = new Error("only_submitted_needs_can_be_shared");
            error.code = "NEED_NOT_SHAREABLE";
            throw error;
          }
          const inserted = await client.query(
            `INSERT INTO need_sharing_consent_events
              (organization_id, need_id, actor_principal_id, action, sharing_scope,
               purpose, audience_organization_ids, expires_at, idempotency_key,
               request_fingerprint, request_id)
             VALUES ($1,$2,$3,'granted',$4,$5,$6,$7,$8,$9,$10)
             RETURNING id, organization_id, need_id, actor_principal_id, action,
                       sharing_scope, purpose, audience_organization_ids, expires_at, created_at`,
            [organizationId, needId, principalId, sharingScope, purpose, uniqueAudience,
              expiresAt.toISOString(), idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId, principalId, action: "need.sharing_consent.granted",
            resourceType: "need_sharing_consent", resourceId: event.id, requestId,
            payload: {
              needId, sharingScope, audienceCount: uniqueAudience.length,
              expiresAt: new Date(event.expires_at).toISOString(),
              purposeHash: createHash("sha256").update(purpose).digest("hex")
            }
          });
          return { ...event, replayed: false };
        });
      }

      async revokeNeedSharingConsent(principalId, organizationId, needId, sharingScope, idempotencyKey, requestId = null) {
        assertUuid(needId, "need");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["consortium", "public"].includes(sharingScope)) throw new TypeError("Sharing scope must be consortium or public");
        const fingerprint = createHash("sha256").update(canonicalJson({ needId, sharingScope, action: "revoked" })).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-sharing-consent:${organizationId}:${needId}:${sharingScope}`
          ]);
          const prior = await client.query(
            `SELECT id, request_fingerprint, action, sharing_scope, purpose, audience_organization_ids, expires_at
               FROM need_sharing_consent_events
              WHERE organization_id = $1 AND idempotency_key = $2`,
            [organizationId, idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint || prior.rows[0].action !== "revoked") {
              const error = new Error("need_sharing_consent_idempotency_key_reused");
              error.code = "NEED_SHARING_CONSENT_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return { ...prior.rows[0], replayed: true };
          }
          const latest = await client.query(
            `SELECT action, purpose, audience_organization_ids, expires_at
               FROM need_sharing_consent_events
              WHERE organization_id = $1 AND need_id = $2 AND sharing_scope = $3
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [organizationId, needId, sharingScope]
          );
          if (!latest.rows[0] || latest.rows[0].action !== "granted") {
            const error = new Error("need_sharing_consent_not_active");
            error.code = "NEED_SHARING_CONSENT_NOT_ACTIVE";
            throw error;
          }
          const current = latest.rows[0];
          const inserted = await client.query(
            `INSERT INTO need_sharing_consent_events
              (organization_id, need_id, actor_principal_id, action, sharing_scope,
               purpose, audience_organization_ids, expires_at, idempotency_key,
               request_fingerprint, request_id)
             VALUES ($1,$2,$3,'revoked',$4,$5,$6,$7,$8,$9,$10)
             RETURNING id, organization_id, need_id, actor_principal_id, action,
                       sharing_scope, purpose, audience_organization_ids, expires_at, created_at`,
            [organizationId, needId, principalId, sharingScope, current.purpose,
              current.audience_organization_ids, current.expires_at, idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId, principalId, action: "need.sharing_consent.revoked",
            resourceType: "need_sharing_consent", resourceId: event.id, requestId,
            payload: { needId, sharingScope, audienceCount: current.audience_organization_ids.length }
          });
          return { ...event, replayed: false };
        });
      }

      async listNeedSharingConsents(principalId, organizationId, needId) {
        assertUuid(needId, "need");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const need = await client.query(
            "SELECT id FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
            [organizationId, needId]
          );
          if (!need.rows[0]) {
            const error = new Error("need_not_found");
            error.code = "NEED_NOT_FOUND";
            throw error;
          }
          const result = await client.query(
            `SELECT DISTINCT ON (sharing_scope)
                    id, need_id, actor_principal_id, action, sharing_scope, purpose,
                    audience_organization_ids, expires_at, created_at,
                    (action = 'granted' AND expires_at > now()) AS active
               FROM need_sharing_consent_events
              WHERE organization_id = $1 AND need_id = $2
              ORDER BY sharing_scope, created_at DESC, id DESC`,
            [organizationId, needId]
          );
          return result.rows;
        });
      }
  }
  for (const name of Object.getOwnPropertyNames(NeedSharingConsentRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(NeedSharingConsentRepository.prototype, name)
    );
  }
}
