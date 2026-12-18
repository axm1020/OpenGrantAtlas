-- Candidate-bound partner invitations with immutable scope snapshots and bilateral decisions.
-- No invitation can be created until the candidate is fully approved and all source access remains valid.

CREATE TABLE opportunity_partner_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  candidate_snapshot_sha256 text NOT NULL CHECK (candidate_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  partner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  partner_profile_fingerprint text NOT NULL CHECK (partner_profile_fingerprint ~ '^[a-f0-9]{64}  scope_snapshot jsonb NOT NULL CHECK (jsonb_typeof(scope_snapshot) = 'object'
    AND octet_length(scope_snapshot::text) <= 20000),
  due_diligence_snapshot jsonb NOT NULL CHECK (jsonb_typeof(due_diligence_snapshot) = 'object'
    AND octet_length(due_diligence_snapshot::text) <= 30000),
  invitation_message text NOT NULL CHECK (length(trim(invitation_message)) BETWEEN 20 AND 2000),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  invited_by text NOT NULL CHECK (length(trim(invited_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  CHECK (candidate_owner_organization_id <> partner_organization_id)
);

CREATE INDEX opportunity_partner_invitations_owner_idx
  ON opportunity_partner_invitations(candidate_owner_organization_id, candidate_id, created_at DESC);
CREATE INDEX opportunity_partner_invitations_partner_idx
  ON opportunity_partner_invitations(partner_organization_id, created_at DESC);

CREATE TABLE opportunity_partner_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('sent', 'accepted', 'declined', 'confirmed', 'withdrawn')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  response_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(response_snapshot) = 'object' AND octet_length(response_snapshot::text) <= 20000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_invitation_events_latest_idx
  ON opportunity_partner_invitation_events(invitation_id, created_at DESC, id DESC);

ALTER TABLE opportunity_partner_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_partner_invitations_party_read
  ON opportunity_partner_invitations FOR SELECT USING (
    (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE POLICY opportunity_partner_invitations_owner_insert
  ON opportunity_partner_invitations FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND invited_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
    AND EXISTS (
      SELECT 1 FROM funding_program_concepts c
       WHERE c.organization_id = candidate_owner_organization_id
         AND c.id = candidate_id AND c.version = candidate_version
         AND c.lifecycle_state = 'approved'
    )
    AND EXISTS (
      SELECT 1 FROM get_funding_program_concept_approval_summary(
        candidate_owner_organization_id, candidate_id, candidate_version
      ) approval
       WHERE approval.total_originators > 0
         AND approval.total_originators = approval.approved_originators
         AND approval.source_access_valid = true
    )
    AND EXISTS (
      SELECT 1 FROM partner_directory_public p
       WHERE p.organization_id = partner_organization_id
         AND p.verification_status = 'verified'
         AND p.updated_at = partner_profile_updated_at
    )
  );

CREATE POLICY opportunity_partner_invitation_events_party_read
  ON opportunity_partner_invitation_events FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_partner_invitations i
      WHERE i.id = invitation_id
        AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_opportunity_partner_invitation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_action text;
  candidate_state text;
  candidate_version integer;
  approval_state record;
  partner_conflict_status text;
  owner_conflict_status text;
  previous_org text;
  previous_actor text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF NOT FOUND OR NEW.actor_organization_id IS DISTINCT FROM current_org
     OR NEW.actor_principal_id IS DISTINCT FROM current_actor THEN
    RAISE EXCEPTION ''partner_invitation_actor_context_invalid'' USING ERRCODE = ''42501'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = current_org AND m.principal_id = current_actor
      AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_invitation_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT action INTO latest_action FROM opportunity_partner_invitation_events
   WHERE invitation_id = NEW.invitation_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''sent'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''partner_invitation_initial_state_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action IN (''accepted'', ''declined'') THEN
    IF current_org <> invitation.partner_organization_id OR latest_action IS DISTINCT FROM ''sent''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_respondable'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' AND (
      NEW.response_snapshot->>''conflictStatus'' IS NULL OR NEW.response_snapshot->>''conflictStatus'' NOT IN (''no_known_conflict'', ''mitigated'')
      OR (NEW.response_snapshot->>''conflictStatus'' = ''mitigated''
        AND length(trim(COALESCE(NEW.response_snapshot->>''mitigationPlan'', ''''))) < 20)
    ) THEN
      RAISE EXCEPTION ''partner_invitation_conflict_declaration_required'' USING ERRCODE = ''22023'';
    END IF;
    IF NEW.action = ''accepted'' THEN
      SELECT disposition INTO partner_conflict_status
        FROM partner_conflict_disclosure_events
       WHERE organization_id = invitation.partner_organization_id
         AND counterparty_organization_id = invitation.candidate_owner_organization_id
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY created_at DESC, id DESC LIMIT 1;
      IF partner_conflict_status IN (''declared'', ''recused'')
         OR (partner_conflict_status = ''mitigated'' AND NEW.response_snapshot->>''conflictStatus'' <> ''mitigated'') THEN
        RAISE EXCEPTION ''partner_invitation_recipient_conflict_review_required'' USING ERRCODE = ''55000'';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM partner_directory_public p
        WHERE p.organization_id = invitation.partner_organization_id
          AND p.verification_status = ''verified''
          AND p.updated_at = invitation.partner_profile_updated_at) THEN
        RAISE EXCEPTION ''partner_invitation_partner_profile_stale'' USING ERRCODE = ''55000'';
      END IF;
      SELECT lifecycle_state, version INTO candidate_state, candidate_version
        FROM funding_program_concepts
       WHERE organization_id = invitation.candidate_owner_organization_id
         AND id = invitation.candidate_id;
      IF candidate_state IS DISTINCT FROM ''approved'' OR candidate_version IS DISTINCT FROM invitation.candidate_version THEN
        RAISE EXCEPTION ''partner_invitation_candidate_approval_stale'' USING ERRCODE = ''55000'';
      END IF;
      previous_org := current_setting(''app.organization_id'', true);
      previous_actor := current_setting(''app.principal_id'', true);
      PERFORM set_config(''app.organization_id'', invitation.candidate_owner_organization_id::text, true);
      PERFORM set_config(''app.principal_id'', invitation.invited_by, true);
      SELECT * INTO approval_state FROM get_funding_program_concept_approval_summary(
        invitation.candidate_owner_organization_id, invitation.candidate_id, invitation.candidate_version
      );
      SELECT disposition INTO owner_conflict_status
        FROM partner_conflict_disclosure_events
       WHERE organization_id = invitation.candidate_owner_organization_id
         AND counterparty_organization_id = invitation.partner_organization_id
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY created_at DESC, id DESC LIMIT 1;
      PERFORM set_config(''app.organization_id'', COALESCE(previous_org, ''''), true);
      PERFORM set_config(''app.principal_id'', COALESCE(previous_actor, ''''), true);
      IF owner_conflict_status IN (''declared'', ''recused'')
         OR (owner_conflict_status = ''mitigated'' AND invitation.due_diligence_snapshot->>''conflictReview'' <> ''mitigated'') THEN
        RAISE EXCEPTION ''partner_invitation_originator_conflict_review_required'' USING ERRCODE = ''55000'';
      END IF;
      IF approval_state.total_originators < 1
         OR approval_state.total_originators <> approval_state.approved_originators
         OR approval_state.source_access_valid IS DISTINCT FROM true THEN
        RAISE EXCEPTION ''partner_invitation_candidate_source_access_stale'' USING ERRCODE = ''55000'';
      END IF;
    END IF;
  ELSIF NEW.action = ''confirmed'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS DISTINCT FROM ''accepted''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_confirmable'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''withdrawn'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NULL OR latest_action NOT IN (''sent'', ''accepted'') THEN
      RAISE EXCEPTION ''partner_invitation_not_withdrawable'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_invitation_event_guard
  BEFORE INSERT ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_invitation_event();

CREATE FUNCTION reject_opportunity_partner_invitation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_partner_invitation_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_partner_invitations_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitations
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();
CREATE TRIGGER opportunity_partner_invitation_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();

CREATE POLICY opportunity_partner_invitation_events_party_insert
  ON opportunity_partner_invitation_events FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id
        AND m.role IN ('owner','admin'))
  );
),
  partner_profile_updated_at timestamptz NOT NULL,
  scope_snapshot jsonb NOT NULL CHECK (jsonb_typeof(scope_snapshot) = 'object'
    AND octet_length(scope_snapshot::text) <= 20000),
  due_diligence_snapshot jsonb NOT NULL CHECK (jsonb_typeof(due_diligence_snapshot) = 'object'
    AND octet_length(due_diligence_snapshot::text) <= 30000),
  invitation_message text NOT NULL CHECK (length(trim(invitation_message)) BETWEEN 20 AND 2000),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  invited_by text NOT NULL CHECK (length(trim(invited_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  CHECK (candidate_owner_organization_id <> partner_organization_id)
);

CREATE INDEX opportunity_partner_invitations_owner_idx
  ON opportunity_partner_invitations(candidate_owner_organization_id, candidate_id, created_at DESC);
CREATE INDEX opportunity_partner_invitations_partner_idx
  ON opportunity_partner_invitations(partner_organization_id, created_at DESC);

CREATE TABLE opportunity_partner_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('sent', 'accepted', 'declined', 'confirmed', 'withdrawn')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  response_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(response_snapshot) = 'object' AND octet_length(response_snapshot::text) <= 20000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_invitation_events_latest_idx
  ON opportunity_partner_invitation_events(invitation_id, created_at DESC, id DESC);

ALTER TABLE opportunity_partner_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_partner_invitations_party_read
  ON opportunity_partner_invitations FOR SELECT USING (
    (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true))
  );

CREATE POLICY opportunity_partner_invitations_owner_insert
  ON opportunity_partner_invitations FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND invited_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
    AND EXISTS (
      SELECT 1 FROM funding_program_concepts c
       WHERE c.organization_id = candidate_owner_organization_id
         AND c.id = candidate_id AND c.version = candidate_version
         AND c.lifecycle_state = 'approved'
    )
    AND EXISTS (
      SELECT 1 FROM get_funding_program_concept_approval_summary(
        candidate_owner_organization_id, candidate_id, candidate_version
      ) approval
       WHERE approval.total_originators > 0
         AND approval.total_originators = approval.approved_originators
         AND approval.source_access_valid = true
    )
    AND EXISTS (
      SELECT 1 FROM partner_directory_public p
       WHERE p.organization_id = partner_organization_id
         AND p.verification_status = 'verified'
    )
  );

CREATE POLICY opportunity_partner_invitation_events_party_read
  ON opportunity_partner_invitation_events FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_partner_invitations i
      WHERE i.id = invitation_id
        AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true))
  );

CREATE FUNCTION guard_opportunity_partner_invitation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_action text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF NOT FOUND OR NEW.actor_organization_id IS DISTINCT FROM current_org
     OR NEW.actor_principal_id IS DISTINCT FROM current_actor THEN
    RAISE EXCEPTION ''partner_invitation_actor_context_invalid'' USING ERRCODE = ''42501'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = current_org AND m.principal_id = current_actor
      AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_invitation_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT action INTO latest_action FROM opportunity_partner_invitation_events
   WHERE invitation_id = NEW.invitation_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''sent'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''partner_invitation_initial_state_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action IN (''accepted'', ''declined'') THEN
    IF current_org <> invitation.partner_organization_id OR latest_action <> ''sent''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_respondable'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' AND (
      NEW.response_snapshot->>''conflictStatus'' IS NULL OR NEW.response_snapshot->>''conflictStatus'' NOT IN (''no_known_conflict'', ''mitigated'')
      OR (NEW.response_snapshot->>''conflictStatus'' = ''mitigated''
        AND length(trim(COALESCE(NEW.response_snapshot->>''mitigationPlan'', ''''))) < 20)
    ) THEN
      RAISE EXCEPTION ''partner_invitation_conflict_declaration_required'' USING ERRCODE = ''22023'';
    END IF;
  ELSIF NEW.action = ''confirmed'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action <> ''accepted''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_confirmable'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''withdrawn'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action NOT IN (''sent'', ''accepted'') THEN
      RAISE EXCEPTION ''partner_invitation_not_withdrawable'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_invitation_event_guard
  BEFORE INSERT ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_invitation_event();

CREATE FUNCTION reject_opportunity_partner_invitation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_partner_invitation_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_partner_invitations_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitations
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();
CREATE TRIGGER opportunity_partner_invitation_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();

CREATE POLICY opportunity_partner_invitation_events_party_insert
  ON opportunity_partner_invitation_events FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id
        AND m.role IN ('owner','admin'))
  );
),
  partner_profile_updated_at timestamptz NOT NULL,
  scope_snapshot jsonb NOT NULL CHECK (jsonb_typeof(scope_snapshot) = 'object'
    AND octet_length(scope_snapshot::text) <= 20000),
  due_diligence_snapshot jsonb NOT NULL CHECK (jsonb_typeof(due_diligence_snapshot) = 'object'
    AND octet_length(due_diligence_snapshot::text) <= 30000),
  invitation_message text NOT NULL CHECK (length(trim(invitation_message)) BETWEEN 20 AND 2000),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  invited_by text NOT NULL CHECK (length(trim(invited_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  CHECK (candidate_owner_organization_id <> partner_organization_id)
);

CREATE INDEX opportunity_partner_invitations_owner_idx
  ON opportunity_partner_invitations(candidate_owner_organization_id, candidate_id, created_at DESC);
CREATE INDEX opportunity_partner_invitations_partner_idx
  ON opportunity_partner_invitations(partner_organization_id, created_at DESC);

CREATE TABLE opportunity_partner_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('sent', 'accepted', 'declined', 'confirmed', 'withdrawn')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  response_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(response_snapshot) = 'object' AND octet_length(response_snapshot::text) <= 20000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_invitation_events_latest_idx
  ON opportunity_partner_invitation_events(invitation_id, created_at DESC, id DESC);

ALTER TABLE opportunity_partner_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_partner_invitations_party_read
  ON opportunity_partner_invitations FOR SELECT USING (
    (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE POLICY opportunity_partner_invitations_owner_insert
  ON opportunity_partner_invitations FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND invited_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
    AND EXISTS (
      SELECT 1 FROM funding_program_concepts c
       WHERE c.organization_id = candidate_owner_organization_id
         AND c.id = candidate_id AND c.version = candidate_version
         AND c.lifecycle_state = 'approved'
    )
    AND EXISTS (
      SELECT 1 FROM get_funding_program_concept_approval_summary(
        candidate_owner_organization_id, candidate_id, candidate_version
      ) approval
       WHERE approval.total_originators > 0
         AND approval.total_originators = approval.approved_originators
         AND approval.source_access_valid = true
    )
    AND EXISTS (
      SELECT 1 FROM partner_directory_public p
       WHERE p.organization_id = partner_organization_id
         AND p.verification_status = 'verified'
         AND p.updated_at = partner_profile_updated_at
    )
  );

CREATE POLICY opportunity_partner_invitation_events_party_read
  ON opportunity_partner_invitation_events FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_partner_invitations i
      WHERE i.id = invitation_id
        AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_opportunity_partner_invitation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_action text;
  candidate_state text;
  candidate_version integer;
  approval_state record;
  partner_conflict_status text;
  owner_conflict_status text;
  previous_org text;
  previous_actor text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF NOT FOUND OR NEW.actor_organization_id IS DISTINCT FROM current_org
     OR NEW.actor_principal_id IS DISTINCT FROM current_actor THEN
    RAISE EXCEPTION ''partner_invitation_actor_context_invalid'' USING ERRCODE = ''42501'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = current_org AND m.principal_id = current_actor
      AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_invitation_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT action INTO latest_action FROM opportunity_partner_invitation_events
   WHERE invitation_id = NEW.invitation_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''sent'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''partner_invitation_initial_state_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action IN (''accepted'', ''declined'') THEN
    IF current_org <> invitation.partner_organization_id OR latest_action IS DISTINCT FROM ''sent''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_respondable'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' AND (
      NEW.response_snapshot->>''conflictStatus'' IS NULL OR NEW.response_snapshot->>''conflictStatus'' NOT IN (''no_known_conflict'', ''mitigated'')
      OR (NEW.response_snapshot->>''conflictStatus'' = ''mitigated''
        AND length(trim(COALESCE(NEW.response_snapshot->>''mitigationPlan'', ''''))) < 20)
    ) THEN
      RAISE EXCEPTION ''partner_invitation_conflict_declaration_required'' USING ERRCODE = ''22023'';
    END IF;
    IF NEW.action = ''accepted'' THEN
      SELECT disposition INTO partner_conflict_status
        FROM partner_conflict_disclosure_events
       WHERE organization_id = invitation.partner_organization_id
         AND counterparty_organization_id = invitation.candidate_owner_organization_id
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY created_at DESC, id DESC LIMIT 1;
      IF partner_conflict_status IN (''declared'', ''recused'')
         OR (partner_conflict_status = ''mitigated'' AND NEW.response_snapshot->>''conflictStatus'' <> ''mitigated'') THEN
        RAISE EXCEPTION ''partner_invitation_recipient_conflict_review_required'' USING ERRCODE = ''55000'';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM partner_directory_public p
        WHERE p.organization_id = invitation.partner_organization_id
          AND p.verification_status = ''verified''
          AND p.updated_at = invitation.partner_profile_updated_at) THEN
        RAISE EXCEPTION ''partner_invitation_partner_profile_stale'' USING ERRCODE = ''55000'';
      END IF;
      SELECT lifecycle_state, version INTO candidate_state, candidate_version
        FROM funding_program_concepts
       WHERE organization_id = invitation.candidate_owner_organization_id
         AND id = invitation.candidate_id;
      IF candidate_state IS DISTINCT FROM ''approved'' OR candidate_version IS DISTINCT FROM invitation.candidate_version THEN
        RAISE EXCEPTION ''partner_invitation_candidate_approval_stale'' USING ERRCODE = ''55000'';
      END IF;
      previous_org := current_setting(''app.organization_id'', true);
      previous_actor := current_setting(''app.principal_id'', true);
      PERFORM set_config(''app.organization_id'', invitation.candidate_owner_organization_id::text, true);
      PERFORM set_config(''app.principal_id'', invitation.invited_by, true);
      SELECT * INTO approval_state FROM get_funding_program_concept_approval_summary(
        invitation.candidate_owner_organization_id, invitation.candidate_id, invitation.candidate_version
      );
      SELECT disposition INTO owner_conflict_status
        FROM partner_conflict_disclosure_events
       WHERE organization_id = invitation.candidate_owner_organization_id
         AND counterparty_organization_id = invitation.partner_organization_id
         AND (valid_until IS NULL OR valid_until > now())
       ORDER BY created_at DESC, id DESC LIMIT 1;
      PERFORM set_config(''app.organization_id'', COALESCE(previous_org, ''''), true);
      PERFORM set_config(''app.principal_id'', COALESCE(previous_actor, ''''), true);
      IF owner_conflict_status IN (''declared'', ''recused'')
         OR (owner_conflict_status = ''mitigated'' AND invitation.due_diligence_snapshot->>''conflictReview'' <> ''mitigated'') THEN
        RAISE EXCEPTION ''partner_invitation_originator_conflict_review_required'' USING ERRCODE = ''55000'';
      END IF;
      IF approval_state.total_originators < 1
         OR approval_state.total_originators <> approval_state.approved_originators
         OR approval_state.source_access_valid IS DISTINCT FROM true THEN
        RAISE EXCEPTION ''partner_invitation_candidate_source_access_stale'' USING ERRCODE = ''55000'';
      END IF;
    END IF;
  ELSIF NEW.action = ''confirmed'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS DISTINCT FROM ''accepted''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_confirmable'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''withdrawn'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NULL OR latest_action NOT IN (''sent'', ''accepted'') THEN
      RAISE EXCEPTION ''partner_invitation_not_withdrawable'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_invitation_event_guard
  BEFORE INSERT ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_invitation_event();

CREATE FUNCTION reject_opportunity_partner_invitation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_partner_invitation_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_partner_invitations_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitations
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();
CREATE TRIGGER opportunity_partner_invitation_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();

CREATE POLICY opportunity_partner_invitation_events_party_insert
  ON opportunity_partner_invitation_events FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id
        AND m.role IN ('owner','admin'))
  );
),
  partner_profile_updated_at timestamptz NOT NULL,
  scope_snapshot jsonb NOT NULL CHECK (jsonb_typeof(scope_snapshot) = 'object'
    AND octet_length(scope_snapshot::text) <= 20000),
  due_diligence_snapshot jsonb NOT NULL CHECK (jsonb_typeof(due_diligence_snapshot) = 'object'
    AND octet_length(due_diligence_snapshot::text) <= 30000),
  invitation_message text NOT NULL CHECK (length(trim(invitation_message)) BETWEEN 20 AND 2000),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  invited_by text NOT NULL CHECK (length(trim(invited_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  CHECK (candidate_owner_organization_id <> partner_organization_id)
);

CREATE INDEX opportunity_partner_invitations_owner_idx
  ON opportunity_partner_invitations(candidate_owner_organization_id, candidate_id, created_at DESC);
CREATE INDEX opportunity_partner_invitations_partner_idx
  ON opportunity_partner_invitations(partner_organization_id, created_at DESC);

CREATE TABLE opportunity_partner_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES opportunity_partner_invitations(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('sent', 'accepted', 'declined', 'confirmed', 'withdrawn')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  response_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(response_snapshot) = 'object' AND octet_length(response_snapshot::text) <= 20000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_partner_invitation_events_latest_idx
  ON opportunity_partner_invitation_events(invitation_id, created_at DESC, id DESC);

ALTER TABLE opportunity_partner_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_partner_invitation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_partner_invitations_party_read
  ON opportunity_partner_invitations FOR SELECT USING (
    (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true))
  );

CREATE POLICY opportunity_partner_invitations_owner_insert
  ON opportunity_partner_invitations FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND invited_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
    AND EXISTS (
      SELECT 1 FROM funding_program_concepts c
       WHERE c.organization_id = candidate_owner_organization_id
         AND c.id = candidate_id AND c.version = candidate_version
         AND c.lifecycle_state = 'approved'
    )
    AND EXISTS (
      SELECT 1 FROM get_funding_program_concept_approval_summary(
        candidate_owner_organization_id, candidate_id, candidate_version
      ) approval
       WHERE approval.total_originators > 0
         AND approval.total_originators = approval.approved_originators
         AND approval.source_access_valid = true
    )
    AND EXISTS (
      SELECT 1 FROM partner_directory_public p
       WHERE p.organization_id = partner_organization_id
         AND p.verification_status = 'verified'
    )
  );

CREATE POLICY opportunity_partner_invitation_events_party_read
  ON opportunity_partner_invitation_events FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_partner_invitations i
      WHERE i.id = invitation_id
        AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true))
  );

CREATE FUNCTION guard_opportunity_partner_invitation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  invitation opportunity_partner_invitations%ROWTYPE;
  latest_action text;
  current_org uuid;
  current_actor text;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  SELECT * INTO invitation FROM opportunity_partner_invitations WHERE id = NEW.invitation_id;
  IF NOT FOUND OR NEW.actor_organization_id IS DISTINCT FROM current_org
     OR NEW.actor_principal_id IS DISTINCT FROM current_actor THEN
    RAISE EXCEPTION ''partner_invitation_actor_context_invalid'' USING ERRCODE = ''42501'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = current_org AND m.principal_id = current_actor
      AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_invitation_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''partner-invitation:'' || NEW.invitation_id::text, 0));
  SELECT action INTO latest_action FROM opportunity_partner_invitation_events
   WHERE invitation_id = NEW.invitation_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''sent'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''partner_invitation_initial_state_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action IN (''accepted'', ''declined'') THEN
    IF current_org <> invitation.partner_organization_id OR latest_action <> ''sent''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_respondable'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' AND (
      NEW.response_snapshot->>''conflictStatus'' IS NULL OR NEW.response_snapshot->>''conflictStatus'' NOT IN (''no_known_conflict'', ''mitigated'')
      OR (NEW.response_snapshot->>''conflictStatus'' = ''mitigated''
        AND length(trim(COALESCE(NEW.response_snapshot->>''mitigationPlan'', ''''))) < 20)
    ) THEN
      RAISE EXCEPTION ''partner_invitation_conflict_declaration_required'' USING ERRCODE = ''22023'';
    END IF;
  ELSIF NEW.action = ''confirmed'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action <> ''accepted''
       OR invitation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_invitation_not_confirmable'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''withdrawn'' THEN
    IF current_org <> invitation.candidate_owner_organization_id OR latest_action NOT IN (''sent'', ''accepted'') THEN
      RAISE EXCEPTION ''partner_invitation_not_withdrawable'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER opportunity_partner_invitation_event_guard
  BEFORE INSERT ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_partner_invitation_event();

CREATE FUNCTION reject_opportunity_partner_invitation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_partner_invitation_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_partner_invitations_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitations
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();
CREATE TRIGGER opportunity_partner_invitation_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_partner_invitation_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_partner_invitation_mutation();

CREATE POLICY opportunity_partner_invitation_events_party_insert
  ON opportunity_partner_invitation_events FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id
        AND m.role IN ('owner','admin'))
  );
