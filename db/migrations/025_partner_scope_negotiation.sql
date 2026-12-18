-- Append-only, bilateral scope negotiation for confirmed opportunity-partner invitations.
-- Each counter-proposal is a new proposal row; prior proposals and responses remain immutable.

CREATE TABLE opportunity_partner_scope_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  proposal_version integer NOT NULL CHECK (proposal_version > 0),
  proposer_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  proposer_principal_id text NOT NULL CHECK (length(trim(proposer_principal_id)) BETWEEN 1 AND 255),
  scope_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(scope_snapshot) = 'object' AND octet_length(scope_snapshot::text) <= 20000
  ),
  rationale text NOT NULL CHECK (length(trim(rationale)) BETWEEN 20 AND 2000),
  expires_at timestamptz NOT NULL,
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invitation_id, proposal_version)
);

CREATE INDEX opportunity_partner_scope_proposals_invitation_idx
  ON opportunity_partner_scope_proposals(invitation_id, proposal_version DESC);

CREATE TABLE opportunity_partner_scope_proposal_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id uuid NOT NULL REFERENCES opportunity_partner_scope_proposals(id) ON DELETE RESTRICT,
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('submitted', 'countered', 'accepted', 'declined', 'withdrawn')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  response_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(response_snapshot) = 'object' AND octet_length(response_snapshot::text) <= 8000
  ),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_scope_proposal_events_latest_idx
  ON opportunity_partner_scope_proposal_events(proposal_id, created_at DESC, id DESC);

ALTER TABLE opportunity_partner_scope_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_proposal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_proposal_events FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_partner_scope_proposals_party_read
  ON opportunity_partner_scope_proposals FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM opportunity_partner_invitations i
       WHERE i.id = invitation_id
         AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    )
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE POLICY opportunity_partner_scope_proposals_party_insert
  ON opportunity_partner_scope_proposals FOR INSERT WITH CHECK (
    proposer_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND proposer_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = proposer_organization_id
        AND m.principal_id = proposer_principal_id
        AND m.role IN ('owner','admin'))
    AND EXISTS (SELECT 1 FROM opportunity_partner_invitations i
      WHERE i.id = invitation_id
        AND (i.candidate_owner_organization_id = proposer_organization_id
          OR i.partner_organization_id = proposer_organization_id))
  );

CREATE POLICY opportunity_partner_scope_events_party_read
  ON opportunity_partner_scope_proposal_events FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM opportunity_partner_invitations i
       WHERE i.id = invitation_id
         AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    )
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE POLICY opportunity_partner_scope_events_party_insert
  ON opportunity_partner_scope_proposal_events FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_opportunity_partner_scope_proposal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_invitation_action text;
  latest_proposal opportunity_partner_scope_proposals%ROWTYPE;
  latest_proposal_action text;
  latest_proposal_actor uuid;
  candidate_state text;
  candidate_version integer;
  approval_state record;
  previous_org text;
  previous_actor text;
BEGIN
  IF NEW.proposer_organization_id IS DISTINCT FROM nullif(current_setting(''app.organization_id'', true), '''')::uuid
     OR NEW.proposer_principal_id IS DISTINCT FROM current_setting(''app.principal_id'', true)
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.proposer_organization_id
         AND m.principal_id = NEW.proposer_principal_id
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_scope_proposal_actor_invalid'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''opportunity-partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF NOT FOUND OR NEW.proposer_organization_id NOT IN
      (invitation.candidate_owner_organization_id, invitation.partner_organization_id) THEN
    RAISE EXCEPTION ''partner_scope_proposal_party_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO latest_invitation_action
    FROM opportunity_partner_invitation_events
   WHERE invitation_id = NEW.invitation_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF latest_invitation_action IS DISTINCT FROM ''confirmed''
     OR invitation.expires_at <= now() OR NEW.expires_at <= now()
     OR NEW.expires_at > invitation.expires_at
     OR NEW.expires_at > now() + interval ''30 days'' THEN
    RAISE EXCEPTION ''partner_scope_negotiation_not_active'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.proposal_version <> (
    SELECT COALESCE(max(proposal_version), 0) + 1
      FROM opportunity_partner_scope_proposals WHERE invitation_id = NEW.invitation_id
  ) THEN
    RAISE EXCEPTION ''partner_scope_proposal_version_conflict'' USING ERRCODE = ''40001'';
  END IF;

  SELECT p.* INTO latest_proposal
    FROM opportunity_partner_scope_proposals p
   WHERE p.invitation_id = NEW.invitation_id
   ORDER BY p.proposal_version DESC LIMIT 1;
  IF FOUND THEN
    SELECT e.action, e.actor_organization_id
      INTO latest_proposal_action, latest_proposal_actor
      FROM opportunity_partner_scope_proposal_events e
     WHERE e.proposal_id = latest_proposal.id
     ORDER BY e.created_at DESC, e.id DESC LIMIT 1;
    IF latest_proposal_action IS DISTINCT FROM ''countered''
       OR latest_proposal_actor IS DISTINCT FROM NEW.proposer_organization_id THEN
      RAISE EXCEPTION ''partner_scope_counterproposal_required'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.proposal_version <> 1 THEN
    RAISE EXCEPTION ''partner_scope_initial_version_invalid'' USING ERRCODE = ''55000'';
  END IF;

  SELECT lifecycle_state, version INTO candidate_state, candidate_version
    FROM funding_program_concepts
   WHERE organization_id = invitation.candidate_owner_organization_id
     AND id = invitation.candidate_id;
  IF candidate_state IS DISTINCT FROM ''approved''
     OR candidate_version IS DISTINCT FROM invitation.candidate_version THEN
    RAISE EXCEPTION ''partner_scope_candidate_revision_stale'' USING ERRCODE = ''55000'';
  END IF;
  previous_org := current_setting(''app.organization_id'', true);
  previous_actor := current_setting(''app.principal_id'', true);
  PERFORM set_config(''app.organization_id'', invitation.candidate_owner_organization_id::text, true);
  PERFORM set_config(''app.principal_id'', invitation.invited_by, true);
  SELECT * INTO approval_state FROM get_funding_program_concept_approval_summary(
    invitation.candidate_owner_organization_id, invitation.candidate_id, invitation.candidate_version
  );
  PERFORM set_config(''app.organization_id'', COALESCE(previous_org, ''''), true);
  PERFORM set_config(''app.principal_id'', COALESCE(previous_actor, ''''), true);
  IF approval_state.total_originators < 1
     OR approval_state.total_originators <> approval_state.approved_originators
     OR approval_state.source_access_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION ''partner_scope_candidate_source_access_stale'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM partner_directory_public p
    WHERE p.organization_id = invitation.partner_organization_id
      AND p.verification_status = ''verified''
      AND p.updated_at::text = invitation.partner_profile_updated_at) THEN
    RAISE EXCEPTION ''partner_scope_partner_profile_stale'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE FUNCTION guard_opportunity_partner_scope_idempotency() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF TG_TABLE_NAME = ''opportunity_partner_scope_proposals'' THEN
    IF EXISTS (SELECT 1 FROM opportunity_partner_scope_proposal_events
      WHERE idempotency_key = NEW.idempotency_key) THEN
      RAISE EXCEPTION ''partner_scope_proposal_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM opportunity_partner_scope_proposals
      WHERE idempotency_key = NEW.idempotency_key) THEN
      RAISE EXCEPTION ''partner_scope_event_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_scope_proposal_idempotency_guard
  BEFORE INSERT ON opportunity_partner_scope_proposals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_scope_idempotency();
CREATE TRIGGER opportunity_partner_scope_event_idempotency_guard
  BEFORE INSERT ON opportunity_partner_scope_proposal_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_scope_idempotency();

CREATE TRIGGER opportunity_partner_scope_proposal_guard
  BEFORE INSERT ON opportunity_partner_scope_proposals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_scope_proposal();

CREATE FUNCTION guard_opportunity_partner_scope_proposal_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  proposal opportunity_partner_scope_proposals%ROWTYPE;
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_action text;
  current_org uuid;
  current_actor text;
  conflict_disposition text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF NEW.actor_organization_id IS DISTINCT FROM current_org
     OR NEW.actor_principal_id IS DISTINCT FROM current_actor
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_scope_event_actor_invalid'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''opportunity-partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT * INTO proposal FROM opportunity_partner_scope_proposals
   WHERE id = NEW.proposal_id AND invitation_id = NEW.invitation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''partner_scope_proposal_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF current_org NOT IN (invitation.candidate_owner_organization_id, invitation.partner_organization_id) THEN
    RAISE EXCEPTION ''partner_scope_event_party_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO latest_action
    FROM opportunity_partner_scope_proposal_events
   WHERE proposal_id = NEW.proposal_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''submitted'' THEN
    IF current_org IS DISTINCT FROM proposal.proposer_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''partner_scope_submission_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''countered'' THEN
    IF current_org = proposal.proposer_organization_id OR latest_action IS DISTINCT FROM ''submitted''
       OR proposal.expires_at <= now() OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_scope_counter_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action IN (''accepted'', ''declined'') THEN
    IF current_org = proposal.proposer_organization_id OR latest_action IS DISTINCT FROM ''submitted''
       OR proposal.expires_at <= now() OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_scope_response_invalid'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' THEN
      IF NEW.response_snapshot->>''conflictStatus'' NOT IN (''no_known_conflict'', ''mitigated'')
         OR (NEW.response_snapshot->>''conflictStatus'' = ''mitigated''
           AND length(trim(COALESCE(NEW.response_snapshot->>''mitigationPlan'', ''''))) < 20) THEN
        RAISE EXCEPTION ''partner_scope_conflict_declaration_required'' USING ERRCODE = ''22023'';
      END IF;
      SELECT disposition INTO conflict_disposition
        FROM partner_conflict_disclosure_events
       WHERE organization_id = current_org
         AND counterparty_organization_id = CASE
           WHEN current_org = invitation.candidate_owner_organization_id THEN invitation.partner_organization_id
           ELSE invitation.candidate_owner_organization_id END
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY created_at DESC, id DESC LIMIT 1;
      IF conflict_disposition IN (''declared'', ''recused'')
         OR (conflict_disposition = ''mitigated'' AND NEW.response_snapshot->>''conflictStatus'' <> ''mitigated'') THEN
        RAISE EXCEPTION ''partner_scope_conflict_review_required'' USING ERRCODE = ''55000'';
      END IF;
    END IF;
  ELSIF NEW.action = ''withdrawn'' THEN
    IF current_org IS DISTINCT FROM proposal.proposer_organization_id OR latest_action IS DISTINCT FROM ''submitted'' THEN
      RAISE EXCEPTION ''partner_scope_withdrawal_invalid'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_scope_proposal_event_guard
  BEFORE INSERT ON opportunity_partner_scope_proposal_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_scope_proposal_event();

CREATE FUNCTION reject_opportunity_partner_scope_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_partner_scope_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER opportunity_partner_scope_proposals_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_scope_proposals
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_scope_mutation();
CREATE TRIGGER opportunity_partner_scope_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_scope_proposal_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_scope_mutation();

GRANT SELECT, INSERT ON opportunity_partner_scope_proposals TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_proposal_events TO opengrant_runtime;
