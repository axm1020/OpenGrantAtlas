import { createHash, randomUUID } from "node:crypto";

export function attachPartnerScopeAgreementRepository(PostgresStore, helpers) {
  const { assertUuid, appendAuditEvent, canonicalJson } = helpers;
  class PartnerRepositoryMethods extends PostgresStore {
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


  }
  for (const name of Object.getOwnPropertyNames(PartnerRepositoryMethods.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(PostgresStore.prototype, name,
      Object.getOwnPropertyDescriptor(PartnerRepositoryMethods.prototype, name));
  }
}
