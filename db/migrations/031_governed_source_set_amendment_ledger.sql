-- Immutable, consent-aware source-set amendment proposals and append-only decisions.
CREATE TABLE funding_program_concept_source_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  base_version integer NOT NULL CHECK (base_version > 0),
  base_snapshot_sha256 text NOT NULL CHECK (base_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  proposed_source_need_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_need_ids) BETWEEN 2 AND 30),
  proposed_source_organization_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_organization_ids) BETWEEN 1 AND 30),
  title_snapshot text NOT NULL CHECK (length(trim(title_snapshot)) BETWEEN 8 AND 240),
  concept_snapshot jsonb NOT NULL CHECK (jsonb_typeof(concept_snapshot) = 'object'),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, concept_id, base_version, base_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256) ON DELETE RESTRICT,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (id, snapshot_sha256),
  UNIQUE (candidate_owner_organization_id, idempotency_key)
);

CREATE UNIQUE INDEX funding_program_concept_source_amendments_one_pending_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id)
  WHERE status = 'pending';
CREATE INDEX funding_program_concept_source_amendments_originators_idx
  ON funding_program_concept_source_amendments USING gin(proposed_source_organization_ids);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL,
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (amendment_id, snapshot_sha256)
    REFERENCES funding_program_concept_source_amendments(id, snapshot_sha256) ON DELETE RESTRICT,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX funding_program_concept_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

CREATE FUNCTION guard_funding_program_concept_source_amendment_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF TG_OP = ''DELETE'' OR
     NEW.id IS DISTINCT FROM OLD.id OR
     NEW.candidate_owner_organization_id IS DISTINCT FROM OLD.candidate_owner_organization_id OR
     NEW.concept_id IS DISTINCT FROM OLD.concept_id OR
     NEW.base_version IS DISTINCT FROM OLD.base_version OR
     NEW.base_snapshot_sha256 IS DISTINCT FROM OLD.base_snapshot_sha256 OR
     NEW.proposed_source_need_ids IS DISTINCT FROM OLD.proposed_source_need_ids OR
     NEW.proposed_source_organization_ids IS DISTINCT FROM OLD.proposed_source_organization_ids OR
     NEW.title_snapshot IS DISTINCT FROM OLD.title_snapshot OR
     NEW.concept_snapshot IS DISTINCT FROM OLD.concept_snapshot OR
     NEW.reason IS DISTINCT FROM OLD.reason OR
     NEW.snapshot_sha256 IS DISTINCT FROM OLD.snapshot_sha256 OR
     NEW.revision_snapshot_sha256 IS DISTINCT FROM OLD.revision_snapshot_sha256 OR
     NEW.created_by IS DISTINCT FROM OLD.created_by OR
     NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR
     NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint OR
     NEW.request_id IS DISTINCT FROM OLD.request_id OR
     NEW.created_at IS DISTINCT FROM OLD.created_at OR
     (NEW.status IS DISTINCT FROM OLD.status AND NOT (
       OLD.status = ''pending'' AND NEW.status IN (''approved'',''rejected'',''superseded'')
     )) THEN
    RAISE EXCEPTION ''funding_program_concept_source_amendment_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER funding_program_concept_source_amendment_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendments
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_source_amendment_immutable();

CREATE FUNCTION reject_funding_program_concept_source_amendment_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_source_amendment_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_source_amendment_events_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
  FOR EACH ROW EXECUTE FUNCTION reject_funding_program_concept_source_amendment_event_mutation();

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_concept_source_amendments_party_read
  ON funding_program_concept_source_amendments FOR SELECT USING (
    (
      candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = candidate_owner_organization_id
          AND m.principal_id = current_setting('app.principal_id', true))
    ) OR (
      nullif(current_setting('app.organization_id', true), '')::uuid = ANY(proposed_source_organization_ids)
      AND EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          AND m.principal_id = current_setting('app.principal_id', true)
          AND m.role IN ('owner','admin'))
    )
  );
CREATE POLICY funding_program_concept_source_amendment_events_party_read
  ON funding_program_concept_source_amendment_events FOR SELECT USING (
    (
      candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = candidate_owner_organization_id
          AND m.principal_id = current_setting('app.principal_id', true))
    ) OR (
      organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = organization_id
          AND m.principal_id = current_setting('app.principal_id', true)
          AND m.role IN ('owner','admin'))
    )
  );

GRANT SELECT, INSERT, UPDATE (status, updated_at)
  ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT ON need_sharing_consent_current, need_consortium_invitation_current,
  funding_program_concept_source_amendments, funding_program_concept_source_amendment_events
  TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, version, lifecycle_state, updated_at)
  ON funding_program_concepts TO opengrant_concept_governor;
GRANT INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
