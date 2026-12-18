-- Independent outcome verification with dual-party evaluator authorization.
CREATE TABLE coalition_execution_evaluator_authorization_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  evaluator_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  authorizing_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('authorized','revoked')),
  appointment_snapshot_sha256 text NOT NULL CHECK (appointment_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  independence_declaration text NOT NULL CHECK (length(trim(independence_declaration)) BETWEEN 30 AND 2000),
  conflict_disclosure jsonb NOT NULL CHECK (jsonb_typeof(conflict_disclosure) = 'object' AND octet_length(conflict_disclosure::text) <= 8000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coalition_execution_evaluator_authorization_latest_idx
 ON coalition_execution_evaluator_authorization_events(workspace_id, evaluator_organization_id, authorizing_organization_id, created_at DESC, id DESC);

CREATE TABLE coalition_execution_independent_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES coalition_execution_workspaces(id) ON DELETE RESTRICT,
  outcome_id uuid NOT NULL REFERENCES coalition_execution_outcomes(id) ON DELETE RESTRICT,
  evidence_id uuid NOT NULL REFERENCES coalition_execution_evidence(id) ON DELETE RESTRICT,
  evaluator_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  reviewer_principal_id text NOT NULL CHECK (length(trim(reviewer_principal_id)) BETWEEN 1 AND 255),
  decision text NOT NULL CHECK (decision IN ('verified','not_verified','inconclusive')),
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  appointment_snapshot_sha256 text NOT NULL CHECK (appointment_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  methodology text NOT NULL CHECK (length(trim(methodology)) BETWEEN 30 AND 4000),
  findings text NOT NULL CHECK (length(trim(findings)) BETWEEN 30 AND 6000),
  limitations text NOT NULL CHECK (length(trim(limitations)) BETWEEN 20 AND 3000),
  verified_metric_value numeric(24,6),
  verified_unit text CHECK (verified_unit IS NULL OR length(trim(verified_unit)) BETWEEN 1 AND 40),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outcome_id, evaluator_organization_id, idempotency_key)
);

ALTER TABLE coalition_execution_evaluator_authorization_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_evaluator_authorization_events FORCE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_independent_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE coalition_execution_independent_verifications FORCE ROW LEVEL SECURITY;

CREATE POLICY coalition_evaluator_authorization_party_read
 ON coalition_execution_evaluator_authorization_events FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
   AND (w.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    OR w.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  OR evaluator_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid::uuid
 );
CREATE POLICY coalition_evaluator_authorization_party_insert
 ON coalition_execution_evaluator_authorization_events FOR INSERT WITH CHECK (
  authorizing_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND actor_principal_id = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m
   WHERE m.organization_id = authorizing_organization_id
    AND m.principal_id = current_setting('app.principal_id', true)
    AND m.role IN ('owner','admin'))
  AND EXISTS (SELECT 1 FROM coalition_execution_workspaces w
   WHERE w.id = workspace_id
    AND authorizing_organization_id IN (w.candidate_owner_organization_id,w.partner_organization_id)
    AND evaluator_organization_id NOT IN (w.candidate_owner_organization_id,w.partner_organization_id))
 );
CREATE POLICY coalition_independent_verifications_read
 ON coalition_execution_independent_verifications FOR SELECT USING (
  evaluator_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  OR EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id
   AND nullif(current_setting('app.organization_id', true), '')::uuid
    IN (w.candidate_owner_organization_id,w.partner_organization_id))
 );
CREATE POLICY coalition_independent_verifications_insert
 ON coalition_execution_independent_verifications FOR INSERT WITH CHECK (
  evaluator_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND reviewer_principal_id = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m
   WHERE m.organization_id = evaluator_organization_id
    AND m.principal_id = current_setting('app.principal_id', true)
    AND m.role IN ('owner','admin'))
 );

CREATE FUNCTION guard_coalition_execution_evaluator_authorization() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
 w coalition_execution_workspaces%ROWTYPE;
BEGIN
 SELECT * INTO w FROM coalition_execution_workspaces WHERE id = NEW.workspace_id;
 IF NOT FOUND OR w.status NOT IN (''active'',''completed'')
  OR NEW.authorizing_organization_id NOT IN (w.candidate_owner_organization_id,w.partner_organization_id)
  OR NEW.evaluator_organization_id IN (w.candidate_owner_organization_id,w.partner_organization_id)
  OR NOT EXISTS (SELECT 1 FROM organization_memberships m
   WHERE m.organization_id = NEW.authorizing_organization_id
    AND m.principal_id = NEW.actor_principal_id AND m.role IN (''owner'',''admin'')) THEN
  RAISE EXCEPTION ''independent_evaluator_authorization_invalid'' USING ERRCODE = ''42501'';
 END IF;
 RETURN NEW;
END;
';
CREATE TRIGGER coalition_execution_evaluator_authorization_guard
 BEFORE INSERT ON coalition_execution_evaluator_authorization_events
 FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_evaluator_authorization();

CREATE FUNCTION guard_coalition_execution_independent_verification() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
 w coalition_execution_workspaces%ROWTYPE;
 o coalition_execution_outcomes%ROWTYPE;
 e coalition_execution_evidence%ROWTYPE;
 party_count integer;
 authorized_count integer;
BEGIN
 SELECT * INTO w FROM coalition_execution_workspaces WHERE id = NEW.workspace_id;
 SELECT * INTO o FROM coalition_execution_outcomes WHERE id = NEW.outcome_id AND workspace_id = NEW.workspace_id;
 SELECT * INTO e FROM coalition_execution_evidence WHERE id = NEW.evidence_id AND workspace_id = NEW.workspace_id;
 IF NOT FOUND OR w.id IS NULL OR o.id IS NULL OR e.id IS NULL
  OR o.evidence_id <> e.id OR e.review_status <> ''accepted''
  OR e.content_sha256 <> NEW.evidence_sha256
  OR NEW.evaluator_organization_id IN (w.candidate_owner_organization_id,w.partner_organization_id)
  OR w.status NOT IN (''active'',''completed'')
  OR NOT EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = NEW.evaluator_organization_id
     AND m.principal_id = NEW.reviewer_principal_id AND m.role IN (''owner'',''admin'')) THEN
  RAISE EXCEPTION ''independent_verification_preconditions_failed'' USING ERRCODE = ''55000'';
 END IF;
 SELECT count(*) INTO party_count FROM (VALUES (w.candidate_owner_organization_id),(w.partner_organization_id)) p(org_id);
 SELECT count(*) INTO authorized_count FROM (
  SELECT DISTINCT ON (authorizing_organization_id) authorizing_organization_id, action, appointment_snapshot_sha256
  FROM coalition_execution_evaluator_authorization_events
  WHERE workspace_id = NEW.workspace_id
   AND evaluator_organization_id = NEW.evaluator_organization_id
  ORDER BY authorizing_organization_id, created_at DESC, id DESC
 ) latest
 WHERE latest.action = ''authorized''
  AND latest.appointment_snapshot_sha256 = NEW.appointment_snapshot_sha256
  AND latest.authorizing_organization_id IN (w.candidate_owner_organization_id,w.partner_organization_id);
 IF authorized_count <> party_count THEN
  RAISE EXCEPTION ''independent_evaluator_requires_current_dual_party_authorization'' USING ERRCODE = ''42501'';
 END IF;
 RETURN NEW;
END;
';
CREATE TRIGGER coalition_execution_independent_verification_guard
 BEFORE INSERT ON coalition_execution_independent_verifications
 FOR EACH ROW EXECUTE FUNCTION guard_coalition_execution_independent_verification();

CREATE FUNCTION reject_coalition_execution_independent_record_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''independent_verification_records_are_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER coalition_execution_evaluator_authorization_immutable
 BEFORE UPDATE OR DELETE ON coalition_execution_evaluator_authorization_events
 FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_independent_record_mutation();
CREATE TRIGGER coalition_execution_independent_verification_immutable
 BEFORE UPDATE OR DELETE ON coalition_execution_independent_verifications
 FOR EACH ROW EXECUTE FUNCTION reject_coalition_execution_independent_record_mutation();

REVOKE ALL ON FUNCTION guard_coalition_execution_evaluator_authorization() FROM PUBLIC;
REVOKE ALL ON FUNCTION guard_coalition_execution_independent_verification() FROM PUBLIC;
REVOKE ALL ON FUNCTION reject_coalition_execution_independent_record_mutation() FROM PUBLIC;
