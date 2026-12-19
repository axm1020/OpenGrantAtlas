import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../../shared/audit-chain.js";

export function attachNeedRepository(PostgresStore, { assertUuid, appendAuditEvent }) {
  class NeedRepository extends PostgresStore {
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

      async inviteNeedConsortiumPartner(principalId, sourceOrganizationId, needId, consentEventId, recipientOrganizationId, idempotencyKey, requestId = null) {
        assertUuid(needId, "need");
        assertUuid(consentEventId, "consent event");
        assertUuid(recipientOrganizationId, "recipient organization");
        assertUuid(idempotencyKey, "idempotency key");
        if (sourceOrganizationId === recipientOrganizationId) throw new TypeError("A consortium invitation must target another organization");
        const fingerprint = createHash("sha256").update(canonicalJson({
          needId, consentEventId, recipientOrganizationId
        })).digest("hex");
        return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-sharing-consent:${sourceOrganizationId}:${needId}:consortium`
          ]);
          const prior = await client.query(
            `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                    need_id, consent_event_id, recipient_organization_id, invitation_expires_at
               FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            const event = prior.rows[0];
            if (event.request_fingerprint !== fingerprint || event.action !== "invited") {
              const error = new Error("need_consortium_invitation_idempotency_key_reused");
              error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return { ...event, replayed: true };
          }
          const consent = await client.query(
            `SELECT c.id, c.expires_at, c.audience_organization_ids,
                    is_current_consortium_consent_for_source($1, $2, $3, $4) AS current
               FROM need_sharing_consent_events c
              WHERE c.organization_id = $1 AND c.need_id = $2 AND c.id = $3
                AND c.action = 'granted' AND c.sharing_scope = 'consortium'`,
            [sourceOrganizationId, needId, consentEventId, recipientOrganizationId]
          );
          const consentRow = consent.rows[0];
          if (!consentRow || !consentRow.current
            || !consentRow.audience_organization_ids.some(id => id.toLowerCase() === recipientOrganizationId.toLowerCase())) {
            const error = new Error("need_consortium_consent_not_active_for_recipient");
            error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
            throw error;
          }
          const existing = await client.query(
            `SELECT invitation_id, action, invitation_expires_at
               FROM (
                 SELECT DISTINCT ON (invitation_id)
                        invitation_id, action, invitation_expires_at, created_at, id
                   FROM need_consortium_invitation_events
                  WHERE source_organization_id = $1 AND need_id = $2
                    AND consent_event_id = $3 AND recipient_organization_id = $4
                  ORDER BY invitation_id, created_at DESC, id DESC
               ) current_invitations
              WHERE action IN ('invited', 'accepted') AND invitation_expires_at > now()
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [sourceOrganizationId, needId, consentEventId, recipientOrganizationId]
          );
          if (existing.rows[0]) {
            const error = new Error("need_consortium_invitation_already_active");
            error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_ACTIVE";
            throw error;
          }
          const invitationExpiresAt = new Date(Math.min(
            new Date(consentRow.expires_at).getTime(),
            Date.now() + 30 * 24 * 60 * 60 * 1000
          ));
          if (invitationExpiresAt.getTime() <= Date.now()) {
            const error = new Error("need_consortium_consent_expired");
            error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
            throw error;
          }
          const invitationId = randomUUID();
          const inserted = await client.query(
            `INSERT INTO need_consortium_invitation_events
              (invitation_id, source_organization_id, need_id, consent_event_id,
               recipient_organization_id, actor_principal_id, action,
               invitation_expires_at, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,'invited',$7,$8,$9,$10)
             RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                       recipient_organization_id, actor_principal_id, action,
                       invitation_expires_at, created_at`,
            [invitationId, sourceOrganizationId, needId, consentEventId,
              recipientOrganizationId, principalId, invitationExpiresAt.toISOString(),
              idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId: sourceOrganizationId, principalId,
            action: "need.consortium_invitation.sent",
            resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
            payload: { needId, consentEventId, recipientOrganizationId, invitationExpiresAt: invitationExpiresAt.toISOString() }
          });
          return { ...event, replayed: false };
        });
      }

      async respondToNeedConsortiumInvitation(principalId, recipientOrganizationId, invitationId, action, idempotencyKey, requestId = null) {
        assertUuid(invitationId, "invitation");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["accepted", "declined"].includes(action)) throw new TypeError("Invitation response must be accepted or declined");
        const fingerprint = createHash("sha256").update(canonicalJson({ invitationId, action })).digest("hex");
        return this.withTenant(principalId, recipientOrganizationId, "administer", async client => {
          const prior = await client.query(
            `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                    need_id, consent_event_id, recipient_organization_id, invitation_expires_at
               FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            const event = prior.rows[0];
            if (event.request_fingerprint !== fingerprint || event.action !== action
              || event.recipient_organization_id !== recipientOrganizationId) {
              const error = new Error("need_consortium_invitation_idempotency_key_reused");
              error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return { ...event, replayed: true };
          }
          const selected = await client.query(
            `SELECT DISTINCT ON (invitation_id)
                    invitation_id, source_organization_id, need_id, consent_event_id,
                    recipient_organization_id, action, invitation_expires_at
               FROM need_consortium_invitation_events
              WHERE invitation_id = $1 AND recipient_organization_id = $2
              ORDER BY invitation_id, created_at DESC, id DESC`,
            [invitationId, recipientOrganizationId]
          );
          const invitation = selected.rows[0];
          if (!invitation) {
            const error = new Error("need_consortium_invitation_not_found");
            error.code = "NEED_CONSORTIUM_INVITATION_NOT_FOUND";
            throw error;
          }
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-sharing-consent:${invitation.source_organization_id}:${invitation.need_id}:consortium`
          ]);
          const latest = await client.query(
            `SELECT action, invitation_expires_at
               FROM need_consortium_invitation_events
              WHERE invitation_id = $1 AND recipient_organization_id = $2
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [invitationId, recipientOrganizationId]
          );
          if (!latest.rows[0] || latest.rows[0].action !== "invited") {
            const error = new Error("need_consortium_invitation_already_resolved");
            error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_RESOLVED";
            throw error;
          }
          if (new Date(latest.rows[0].invitation_expires_at).getTime() <= Date.now()) {
            const error = new Error("need_consortium_invitation_expired");
            error.code = "NEED_CONSORTIUM_INVITATION_EXPIRED";
            throw error;
          }
          if (action === "accepted") {
            const consent = await client.query(
              "SELECT is_current_consortium_consent($1,$2,$3) AS current",
              [invitation.source_organization_id, invitation.need_id, invitation.consent_event_id]
            );
            if (!consent.rows[0]?.current) {
              const error = new Error("need_consortium_consent_not_active_for_recipient");
              error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
              throw error;
            }
          }
          const inserted = await client.query(
            `INSERT INTO need_consortium_invitation_events
              (invitation_id, source_organization_id, need_id, consent_event_id,
               recipient_organization_id, actor_principal_id, action,
               invitation_expires_at, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                       recipient_organization_id, actor_principal_id, action,
                       invitation_expires_at, created_at`,
            [invitationId, invitation.source_organization_id, invitation.need_id,
              invitation.consent_event_id, recipientOrganizationId, principalId, action,
              latest.rows[0].invitation_expires_at, idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId: recipientOrganizationId, principalId,
            action: `need.consortium_invitation.${action}`,
            resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
            payload: { sourceOrganizationId: invitation.source_organization_id, needId: invitation.need_id }
          });
          return { ...event, replayed: false };
        });
      }

      async revokeNeedConsortiumInvitation(principalId, sourceOrganizationId, needId, invitationId, idempotencyKey, requestId = null) {
        assertUuid(needId, "need");
        assertUuid(invitationId, "invitation");
        assertUuid(idempotencyKey, "idempotency key");
        const fingerprint = createHash("sha256").update(canonicalJson({ needId, invitationId, action: "revoked" })).digest("hex");
        return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `need-sharing-consent:${sourceOrganizationId}:${needId}:consortium`
          ]);
          const prior = await client.query(
            `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                    need_id, consent_event_id, recipient_organization_id, invitation_expires_at
               FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            const event = prior.rows[0];
            if (event.request_fingerprint !== fingerprint || event.action !== "revoked") {
              const error = new Error("need_consortium_invitation_idempotency_key_reused");
              error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return { ...event, replayed: true };
          }
          const latest = await client.query(
            `SELECT invitation_id, consent_event_id, recipient_organization_id, action, invitation_expires_at
               FROM need_consortium_invitation_events
              WHERE invitation_id = $1 AND source_organization_id = $2 AND need_id = $3
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [invitationId, sourceOrganizationId, needId]
          );
          if (!latest.rows[0]) {
            const error = new Error("need_consortium_invitation_not_found");
            error.code = "NEED_CONSORTIUM_INVITATION_NOT_FOUND";
            throw error;
          }
          if (!["invited", "accepted"].includes(latest.rows[0].action)) {
            const error = new Error("need_consortium_invitation_already_resolved");
            error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_RESOLVED";
            throw error;
          }
          const inserted = await client.query(
            `INSERT INTO need_consortium_invitation_events
              (invitation_id, source_organization_id, need_id, consent_event_id,
               recipient_organization_id, actor_principal_id, action,
               invitation_expires_at, idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,'revoked',$7,$8,$9,$10)
             RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                       recipient_organization_id, actor_principal_id, action,
                       invitation_expires_at, created_at`,
            [invitationId, sourceOrganizationId, needId, latest.rows[0].consent_event_id,
              latest.rows[0].recipient_organization_id, principalId, latest.rows[0].invitation_expires_at,
              idempotencyKey, fingerprint, requestId]
          );
          const event = inserted.rows[0];
          await appendAuditEvent(client, {
            organizationId: sourceOrganizationId, principalId,
            action: "need.consortium_invitation.revoked",
            resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
            payload: { needId, recipientOrganizationId: latest.rows[0].recipient_organization_id }
          });
          return { ...event, replayed: false };
        });
      }

      async listNeedConsortiumInvitations(principalId, sourceOrganizationId, needId, { limit = 50, offset = 0 } = {}) {
        assertUuid(needId, "need");
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
          const need = await client.query(
            "SELECT id FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
            [sourceOrganizationId, needId]
          );
          if (!need.rows[0]) {
            const error = new Error("need_not_found");
            error.code = "NEED_NOT_FOUND";
            throw error;
          }
          const result = await client.query(
            `SELECT DISTINCT ON (invitation_id)
                    id, invitation_id, need_id, consent_event_id, recipient_organization_id,
                    actor_principal_id, action, invitation_expires_at, created_at,
                    (action = 'accepted' AND invitation_expires_at > now()
                      AND is_current_consortium_consent_for_source(
                        source_organization_id, need_id, consent_event_id, recipient_organization_id
                      )) AS access_granted
               FROM need_consortium_invitation_events
              WHERE source_organization_id = $1 AND need_id = $2
              ORDER BY invitation_id, created_at DESC, id DESC
              LIMIT $3 OFFSET $4`,
            [sourceOrganizationId, needId, safeLimit, safeOffset]
          );
          return result.rows;
        });
      }

      async listIncomingNeedConsortiumInvitations(principalId, recipientOrganizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, recipientOrganizationId, "administer", async client => {
          const result = await client.query(
            `SELECT DISTINCT ON (invitation_id)
                    id, invitation_id, source_organization_id, need_id, consent_event_id,
                    actor_principal_id, action, invitation_expires_at, created_at,
                    (action = 'invited' AND invitation_expires_at > now()
                      AND is_current_consortium_consent(source_organization_id, need_id, consent_event_id)) AS pending
               FROM need_consortium_invitation_events
              WHERE recipient_organization_id = $1
              ORDER BY invitation_id, created_at DESC, id DESC
              LIMIT $2 OFFSET $3`,
            [recipientOrganizationId, safeLimit, safeOffset]
          );
          return result.rows;
        });
      }
  }
  for (const name of Object.getOwnPropertyNames(NeedRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(NeedRepository.prototype, name)
    );
  }
}
