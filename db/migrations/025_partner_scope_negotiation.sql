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

-- Dual-party approval of a negotiated coalition scope and governed execution tracking.
-- Scope acceptance is not a financing commitment, contract signature, or disbursement.

CREATE TABLE opportunity_partner_scope_agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  proposal_id uuid NOT NULL REFERENCES opportunity_partner_scope_proposals(id) ON DELETE RESTRICT,
  candidate_owner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  partner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  candidate_snapshot_sha256 text NOT NULL CHECK (candidate_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  scope_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(scope_snapshot) = 'object' AND octet_length(scope_snapshot::text) <= 20000
  ),
  accepted_proposal_version integer NOT NULL CHECK (accepted_proposal_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  UNIQUE (invitation_id),
  UNIQUE (candidate_owner_organization_id, candidate_id, accepted_proposal_version),
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  CHECK (candidate_owner_organization_id <> partner_organization_id)
);

CREATE TABLE opportunity_partner_scope_agreement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id uuid NOT NULL REFERENCES opportunity_partner_scope_agreements(id) ON DELETE RESTRICT,
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('originator_approved', 'partner_approved', 'revoked')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_scope_agreement_events_latest_idx
  ON opportunity_partner_scope_agreement_events(agreement_id, created_at DESC, id DESC);

CREATE TABLE coalition_execution_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agreement_id uuid NOT NULL UNIQUE REFERENCES opportunity_partner_scope_agreements(id) ON DELETE RESTRICT,
  candidate_owner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  partner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  scope_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(scope_snapshot) = 'object' AND octet_length(scope_snapshot::text) <= 20000
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
  start_date date,
  target_end_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  CHECK (start_date IS NULL OR target_end_date IS NULL OR target_end_date >= start_date)
);

CREATE TABLE coalition_execution_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  milestone_number integer NOT NULL CHECK (milestone_number > 0),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 5 AND 240),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 3000),
  responsible_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  target_date date,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'in_progress', 'blocked', 'submitted', 'accepted', 'rejected', 'cancelled')),
  acceptance_criteria jsonb NOT NULL CHECK (
    jsonb_typeof(acceptance_criteria) = 'array' AND jsonb_array_length(acceptance_criteria) BETWEEN 1 AND 30
    AND octet_length(acceptance_criteria::text) <= 10000
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  UNIQUE (workspace_id, milestone_number)
);

CREATE TABLE coalition_execution_milestone_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  milestone_id uuid NOT NULL REFERENCES coalition_execution_milestones(id) ON DELETE RESTRICT,
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('started', 'blocked', 'submitted', 'accepted', 'rejected', 'reopened', 'cancelled')),
  note text CHECK (note IS NULL OR length(trim(note)) BETWEEN 3 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coalition_execution_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  milestone_id uuid REFERENCES coalition_execution_milestones(id) ON DELETE RESTRICT,
  submitted_by_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  submitted_by text NOT NULL CHECK (length(trim(submitted_by)) BETWEEN 1 AND 255),
  evidence_type text NOT NULL CHECK (evidence_type IN ('deliverable', 'verification', 'financial_report', 'beneficiary_feedback', 'outcome_measure', 'other')),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 5 AND 240),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 3000),
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  measurement_period_start date,
  measurement_period_end date,
  metric_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(metric_snapshot) = 'object' AND octet_length(metric_snapshot::text) <= 12000
  ),
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'accepted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  CHECK (measurement_period_start IS NULL OR measurement_period_end IS NULL OR measurement_period_end >= measurement_period_start)
);

CREATE TABLE coalition_execution_evidence_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_id uuid NOT NULL REFERENCES coalition_execution_evidence(id) ON DELETE RESTRICT,
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  reviewer_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  reviewer text NOT NULL CHECK (length(trim(reviewer)) BETWEEN 1 AND 255),
  decision text NOT NULL CHECK (decision IN ('accepted', 'rejected')),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 10 AND 2000),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE coalition_execution_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  evidence_id uuid NOT NULL REFERENCES coalition_execution_evidence(id) ON DELETE RESTRICT,
  reported_by_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  metric_code text NOT NULL CHECK (length(trim(metric_code)) BETWEEN 2 AND 100),
  metric_name text NOT NULL CHECK (length(trim(metric_name)) BETWEEN 3 AND 240),
  metric_value numeric(24,6) NOT NULL,
  unit text NOT NULL CHECK (length(trim(unit)) BETWEEN 1 AND 40),
  baseline_value numeric(24,6),
  target_value numeric(24,6),
  measurement_method text NOT NULL CHECK (length(trim(measurement_method)) BETWEEN 20 AND 2000),
  measurement_period_start date NOT NULL,
  measurement_period_end date NOT NULL,
  verification_status text NOT NULL DEFAULT 'reported' CHECK (verification_status IN ('reported', 'evidence_reviewed', 'independently_verified')),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  CHECK (measurement_period_end >= measurement_period_start)
);

ALTER TABLE opportunity_partner_scope_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_agreements FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_agreement_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_scope_agreement_events FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_workspaces FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_milestones ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_milestones FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_milestone_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_milestone_events FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_evidence_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_evidence_review_events FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_outcomes FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_scope_agreement_party_read ON opportunity_partner_scope_agreements FOR SELECT USING (
  candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
);
CREATE POLICY opportunity_scope_agreement_party_insert ON opportunity_partner_scope_agreements FOR INSERT WITH CHECK (
  candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id
    AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);
CREATE POLICY opportunity_scope_agreement_event_party_read ON opportunity_partner_scope_agreement_events FOR SELECT USING (
  EXISTS (SELECT 1 FROM opportunity_partner_scope_agreements a WHERE a.id = agreement_id
    AND (a.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR a.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY opportunity_scope_agreement_event_party_insert ON opportunity_partner_scope_agreement_events FOR INSERT WITH CHECK (
  actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND actor_principal_id = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = actor_organization_id
    AND m.principal_id = actor_principal_id AND m.role IN ('owner','admin'))
);
CREATE POLICY coalition_workspace_party_read ON coalition_execution_workspaces FOR SELECT USING (
  candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
);
CREATE POLICY coalition_workspace_party_insert ON coalition_execution_workspaces FOR INSERT WITH CHECK (
  created_by = current_setting('app.principal_id', true)
  AND (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  AND EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND m.principal_id = current_setting('app.principal_id', true)
      AND m.role IN ('owner','admin'))
  AND EXISTS (SELECT 1 FROM opportunity_partner_scope_agreements a
    WHERE a.id = agreement_id AND a.candidate_owner_organization_id = candidate_owner_organization_id
      AND a.partner_organization_id = partner_organization_id)
);
CREATE POLICY coalition_milestone_party_read ON coalition_execution_milestones FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY coalition_milestone_party_insert ON coalition_execution_milestones FOR INSERT WITH CHECK (
  created_by = current_setting('app.principal_id', true)
  AND responsible_organization_id IN (
    SELECT candidate_owner_organization_id FROM coalition_execution_workspaces WHERE id = workspace_id
    UNION SELECT partner_organization_id FROM coalition_execution_workspaces WHERE id = workspace_id
  )
  AND EXISTS (SELECT 1 FROM coalition_execution_workspaces w
    WHERE w.id = workspace_id AND w.status = 'active'
      AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);
CREATE POLICY coalition_milestone_event_party_read ON coalition_execution_milestone_events FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY coalition_milestone_event_party_insert ON coalition_execution_milestone_events FOR INSERT WITH CHECK (
  actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND actor_principal_id = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = actor_organization_id
    AND m.principal_id = actor_principal_id AND m.role IN ('owner','admin'))
);
CREATE POLICY coalition_evidence_party_read ON coalition_execution_evidence FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY coalition_evidence_party_insert ON coalition_execution_evidence FOR INSERT WITH CHECK (
  submitted_by_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND submitted_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = submitted_by_organization_id
    AND m.principal_id = submitted_by AND m.role IN ('owner','admin','editor'))
  AND EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND w.status = 'active'
    AND submitted_by_organization_id IN (w.candidate_owner_organization_id, w.partner_organization_id))
);
CREATE POLICY coalition_evidence_review_party_read ON coalition_execution_evidence_review_events FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY coalition_evidence_review_party_insert ON coalition_execution_evidence_review_events FOR INSERT WITH CHECK (
  reviewer_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND reviewer = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = reviewer_organization_id
    AND m.principal_id = reviewer AND m.role IN ('owner','admin'))
  AND EXISTS (SELECT 1 FROM coalition_execution_evidence e WHERE e.id = evidence_id
    AND e.workspace_id = workspace_id AND e.submitted_by_organization_id <> reviewer_organization_id
    AND e.content_sha256 = coalition_execution_evidence_review_events.content_sha256)
  AND NOT EXISTS (SELECT 1 FROM coalition_execution_evidence_review_events prior
    WHERE prior.evidence_id = coalition_execution_evidence_review_events.evidence_id)
);
CREATE POLICY coalition_outcome_party_read ON coalition_execution_outcomes FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
    AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
);
CREATE POLICY coalition_outcome_party_insert ON coalition_execution_outcomes FOR INSERT WITH CHECK (
  reported_by_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id AND w.status = 'active'
    AND reported_by_organization_id IN (w.candidate_owner_organization_id, w.partner_organization_id))
  AND EXISTS (SELECT 1 FROM coalition_execution_evidence e WHERE e.id = evidence_id
    AND e.workspace_id = workspace_id AND e.submitted_by_organization_id = reported_by_organization_id)
  AND EXISTS (SELECT 1 FROM coalition_execution_evidence_review_events r
    WHERE r.evidence_id = coalition_execution_outcomes.evidence_id AND r.decision = 'accepted')
);

CREATE FUNCTION guard_opportunity_partner_scope_agreement_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  agreement opportunity_partner_scope_agreements%ROWTYPE;
  proposal_action text;
  latest_agreement_action text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS DISTINCT FROM NEW.actor_organization_id OR current_actor IS DISTINCT FROM NEW.actor_principal_id
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org
       AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''coalition_agreement_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''opportunity-partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT * INTO agreement FROM opportunity_partner_scope_agreements WHERE id = NEW.agreement_id;
  IF NOT FOUND OR agreement.invitation_id <> NEW.invitation_id
     OR current_org NOT IN (agreement.candidate_owner_organization_id, agreement.partner_organization_id) THEN
    RAISE EXCEPTION ''coalition_agreement_party_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO proposal_action FROM opportunity_partner_scope_proposal_events
   WHERE proposal_id = agreement.proposal_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF proposal_action IS DISTINCT FROM ''accepted'' THEN
    RAISE EXCEPTION ''coalition_agreement_requires_accepted_final_scope'' USING ERRCODE = ''55000'';
  END IF;
  SELECT action INTO latest_agreement_action FROM opportunity_partner_scope_agreement_events
   WHERE agreement_id = agreement.id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''originator_approved'' THEN
    IF current_org <> agreement.candidate_owner_organization_id
       OR latest_agreement_action IS NOT NULL THEN
      RAISE EXCEPTION ''coalition_agreement_originator_approval_order_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''partner_approved'' THEN
    IF current_org <> agreement.partner_organization_id
       OR latest_agreement_action IS DISTINCT FROM ''originator_approved'' THEN
      RAISE EXCEPTION ''coalition_agreement_partner_approval_order_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''revoked'' THEN
    IF latest_agreement_action IS NULL OR latest_agreement_action = ''revoked'' THEN
      RAISE EXCEPTION ''coalition_agreement_revocation_invalid'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_scope_agreement_event_guard
  BEFORE INSERT ON opportunity_partner_scope_agreement_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_scope_agreement_event();

CREATE FUNCTION guard_coalition_execution_milestone_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  milestone coalition_execution_milestones%ROWTYPE;
  workspace coalition_execution_workspaces%ROWTYPE;
  latest_action text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS DISTINCT FROM NEW.actor_organization_id OR current_actor IS DISTINCT FROM NEW.actor_principal_id
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org
       AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''coalition_execution_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''coalition-workspace:'' || NEW.workspace_id::text, 0));
  SELECT * INTO milestone FROM coalition_execution_milestones WHERE id = NEW.milestone_id AND workspace_id = NEW.workspace_id;
  SELECT * INTO workspace FROM coalition_execution_workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND OR current_org NOT IN (workspace.candidate_owner_organization_id, workspace.partner_organization_id)
     OR workspace.status <> ''active'' THEN
    RAISE EXCEPTION ''coalition_execution_workspace_not_active'' USING ERRCODE = ''55000'';
  END IF;
  IF (current_org <> milestone.responsible_organization_id
       AND NEW.action IN (''started'', ''submitted'', ''blocked''))
     OR (current_org = milestone.responsible_organization_id
       AND NEW.action IN (''accepted'', ''rejected'')) THEN
    RAISE EXCEPTION ''coalition_milestone_responsible_party_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO latest_action FROM coalition_execution_milestone_events
   WHERE milestone_id = NEW.milestone_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF NEW.action = ''started'' AND latest_action IS NOT NULL THEN
    RAISE EXCEPTION ''coalition_milestone_start_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''blocked'' AND latest_action NOT IN (''started'', ''reopened'') THEN
    RAISE EXCEPTION ''coalition_milestone_block_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''submitted'' AND latest_action NOT IN (''started'', ''reopened'') THEN
    RAISE EXCEPTION ''coalition_milestone_submit_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''accepted'' AND (current_org = milestone.responsible_organization_id
      OR latest_action IS DISTINCT FROM ''submitted'') THEN
    RAISE EXCEPTION ''coalition_milestone_accept_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''rejected'' AND (current_org = milestone.responsible_organization_id
      OR latest_action IS DISTINCT FROM ''submitted'') THEN
    RAISE EXCEPTION ''coalition_milestone_reject_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''reopened'' AND (latest_action NOT IN (''accepted'', ''rejected'', ''blocked'')) THEN
    RAISE EXCEPTION ''coalition_milestone_reopen_transition_invalid'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''cancelled'' AND latest_action IN (''accepted'', ''cancelled'') THEN
    RAISE EXCEPTION ''coalition_milestone_cancel_transition_invalid'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER coalition_execution_milestone_event_guard
  BEFORE INSERT ON coalition_execution_milestone_events
  FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_milestone_event();

CREATE FUNCTION reject_coalition_execution_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''coalition_execution_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER opportunity_partner_scope_agreements_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_scope_agreements
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER opportunity_partner_scope_agreement_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_scope_agreement_events
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER coalition_execution_milestones_immutable
  BEFORE UPDATE OR DELETE ON coalition_execution_milestones
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER coalition_execution_milestone_events_immutable
  BEFORE UPDATE OR DELETE ON coalition_execution_milestone_events
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER coalition_execution_evidence_immutable
  BEFORE UPDATE OR DELETE ON coalition_execution_evidence
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER coalition_execution_evidence_review_events_immutable
  BEFORE UPDATE OR DELETE ON coalition_execution_evidence_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();
CREATE TRIGGER coalition_execution_outcomes_immutable
  BEFORE UPDATE OR DELETE ON coalition_execution_outcomes
  FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_mutation();

CREATE FUNCTION guard_coalition_execution_evidence_review() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  evidence coalition_execution_evidence%ROWTYPE;
  workspace coalition_execution_workspaces%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(''coalition-evidence:'' || NEW.evidence_id::text, 0));
  SELECT * INTO evidence FROM coalition_execution_evidence WHERE id = NEW.evidence_id;
  SELECT * INTO workspace FROM coalition_execution_workspaces WHERE id = NEW.workspace_id;
  IF NOT FOUND OR evidence.workspace_id <> NEW.workspace_id
     OR evidence.content_sha256 <> NEW.content_sha256
     OR EXISTS (SELECT 1 FROM coalition_execution_evidence_review_events r WHERE r.evidence_id = evidence.id)
     OR NEW.reviewer_organization_id = evidence.submitted_by_organization_id
     OR workspace.status <> ''active''
     OR NEW.reviewer_organization_id NOT IN (workspace.candidate_owner_organization_id, workspace.partner_organization_id) THEN
    RAISE EXCEPTION ''coalition_evidence_review_precondition_invalid'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER coalition_execution_evidence_review_guard
  BEFORE INSERT ON coalition_execution_evidence_review_events
  FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_evidence_review();

CREATE FUNCTION guard_coalition_execution_outcome() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  evidence coalition_execution_evidence%ROWTYPE;
BEGIN
  SELECT * INTO evidence FROM coalition_execution_evidence WHERE id = NEW.evidence_id;
  IF NOT FOUND OR evidence.workspace_id <> NEW.workspace_id
     OR NEW.reported_by_organization_id <> evidence.submitted_by_organization_id
     OR NOT EXISTS (SELECT 1 FROM coalition_execution_evidence_review_events r
       WHERE r.evidence_id = evidence.id AND r.decision = ''accepted'') THEN
    RAISE EXCEPTION ''coalition_outcome_requires_accepted_evidence'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER coalition_execution_outcome_guard
  BEFORE INSERT ON coalition_execution_outcomes
  FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_outcome();

CREATE FUNCTION guard_coalition_execution_workspace_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  agreement opportunity_partner_scope_agreements%ROWTYPE;
  invitation opportunity_partner_invitations%ROWTYPE;
  candidate funding_program_concepts%ROWTYPE;
BEGIN
  SELECT * INTO agreement FROM opportunity_partner_scope_agreements WHERE id = NEW.agreement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''coalition_execution_agreement_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = agreement.invitation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''coalition_execution_invitation_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  SELECT * INTO candidate FROM funding_program_concepts
    WHERE organization_id = invitation.candidate_owner_organization_id AND id = invitation.candidate_id;
  IF candidate.lifecycle_state <> ''approved'' OR candidate.version <> invitation.candidate_version
     OR agreement.candidate_version <> invitation.candidate_version
     OR agreement.candidate_snapshot_sha256 <> invitation.candidate_snapshot_sha256 THEN
    RAISE EXCEPTION ''coalition_execution_candidate_snapshot_stale'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.candidate_owner_organization_id <> invitation.candidate_owner_organization_id
     OR NEW.partner_organization_id <> invitation.partner_organization_id
     OR NEW.candidate_id <> invitation.candidate_id
     OR NEW.candidate_version <> invitation.candidate_version
     OR NEW.scope_snapshot <> agreement.scope_snapshot THEN
    RAISE EXCEPTION ''coalition_execution_agreement_scope_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF (SELECT count(DISTINCT actor_organization_id)
        FROM opportunity_partner_scope_agreement_events
       WHERE agreement_id = NEW.agreement_id
         AND action IN (''originator_approved'', ''partner_approved'')) <> 2
     OR (SELECT count(*) FROM opportunity_partner_scope_agreement_events
        WHERE agreement_id = NEW.agreement_id AND action = ''revoked'') > 0 THEN
    RAISE EXCEPTION ''coalition_execution_requires_dual_party_scope_approval'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER coalition_execution_workspace_guard
  BEFORE INSERT ON coalition_execution_workspaces
  FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_workspace_insert();

GRANT SELECT, INSERT ON opportunity_partner_scope_agreements TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_agreement_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_workspaces TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_milestones TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_milestone_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_evidence TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_evidence_review_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_outcomes TO opengrant_runtime;
