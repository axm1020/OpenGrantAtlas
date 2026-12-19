import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../../shared/audit-chain.js";

export function attachNeedConsortiumInvitationRepository(PostgresStore, { assertUuid, appendAuditEvent }) {
  class ConsortiumInvitationRepository extends PostgresStore {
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
  for (const name of Object.getOwnPropertyNames(ConsortiumInvitationRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(ConsortiumInvitationRepository.prototype, name)
    );
  }
}
