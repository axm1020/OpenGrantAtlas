-- Durable opportunity-candidate revisions and per-originator approval ledger.
-- Candidate approval is a hard gate: external partner invitations must not be
-- initiated until every originating organization has approved the exact revision.

ALTER TABLE funding_program_concepts
  ADD COLUMN idempotency_key uuid,
  ADD COLUMN request_fingerprint text,
  ADD CONSTRAINT funding_program_concepts_idempotency_pair_check
    CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)),
  ADD CONSTRAINT funding_program_concepts_request_fingerprint_check
    CHECK (request_fingerprint IS NULL OR request_fingerprint ~ '^[a-f0-9]{64}
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept_snapshot jsonb NOT NULL CHECK (jsonb_typeof(concept_snapshot) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) BETWEEN 2 AND 30),
  source_organization_ids uuid[] NOT NULL CHECK (cardinality(source_organization_ids) BETWEEN 1 AND 30),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, concept_id, version),
  UNIQUE (organization_id, concept_id, version, snapshot_sha256)
);

CREATE TABLE funding_program_concept_originators (
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  originator_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_owner_organization_id, concept_id, originator_organization_id),
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT
);

CREATE TABLE funding_program_concept_approval_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('approved', 'revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, concept_id, version, snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT
);

CREATE INDEX funding_program_concept_approvals_latest_idx
  ON funding_program_concept_approval_events(candidate_owner_organization_id, concept_id,
    version, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_concept_revisions_owner_read
  ON funding_program_concept_revisions FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_revisions_owner_insert
  ON funding_program_concept_revisions FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_originators_owner_read
  ON funding_program_concept_originators FOR SELECT USING (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_originators_owner_insert
  ON funding_program_concept_originators FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_approvals_originator_read
  ON funding_program_concept_approval_events FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_funding_program_concept_revision_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_revision_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_revision_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_revision_immutable();

CREATE FUNCTION guard_funding_program_concept_approval_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_approval_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_approval_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_approval_events
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_approval_immutable();

CREATE FUNCTION record_funding_program_concept_approval(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  target_version integer,
  target_snapshot_sha256 text,
  target_action text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(event_id uuid, approval_action text, replayed boolean, all_originators_approved boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  prior funding_program_concept_approval_events%ROWTYPE;
  candidate funding_program_concepts%ROWTYPE;
  revision funding_program_concept_revisions%ROWTYPE;
  inserted funding_program_concept_approval_events%ROWTYPE;
  total_originators integer;
  approved_originators integer;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'', ''admin'')) THEN
    RAISE EXCEPTION ''originator_admin_approval_required'' USING ERRCODE = ''42501'';
  END IF;
  IF target_action IS NULL OR target_action NOT IN (''approved'', ''revoked'')
     OR target_snapshot_sha256 IS NULL OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ ''^[a-f0-9]{64}
    RAISE EXCEPTION ''invalid_candidate_approval_request'' USING ERRCODE = ''22023'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));
  SELECT * INTO prior FROM funding_program_concept_approval_events
   WHERE idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior.organization_id <> current_org
       OR prior.request_fingerprint <> target_request_fingerprint
       OR prior.action <> target_action
       OR prior.version <> target_version
       OR prior.snapshot_sha256 <> target_snapshot_sha256 THEN
      RAISE EXCEPTION ''candidate_approval_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    SELECT count(*) INTO total_originators FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
    SELECT count(*) INTO approved_originators FROM (
      SELECT DISTINCT ON (organization_id) organization_id, action
        FROM funding_program_concept_approval_events
       WHERE candidate_owner_organization_id = target_owner_organization_id
         AND concept_id = target_concept_id AND version = target_version
       ORDER BY organization_id, created_at DESC, id DESC
    ) latest WHERE action = ''approved'';
    RETURN QUERY SELECT prior.id, prior.action, true, total_originators > 0 AND approved_originators = total_originators;
    RETURN;
  END IF;
  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;
  IF NOT FOUND OR candidate.lifecycle_state NOT IN (''awaiting_consent'', ''approved'')
     OR candidate.version <> target_version THEN
    RAISE EXCEPTION ''candidate_revision_not_approvable'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id AND concept_id = target_concept_id
     AND version = target_version AND snapshot_sha256 = target_snapshot_sha256;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_revision_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM funding_program_concept_originators o
    WHERE o.candidate_owner_organization_id = target_owner_organization_id
      AND o.concept_id = target_concept_id AND o.originator_organization_id = current_org) THEN
    RAISE EXCEPTION ''organization_is_not_a_candidate_originator'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO approval_action FROM (
    SELECT action FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
       AND organization_id = current_org
     ORDER BY created_at DESC, id DESC LIMIT 1
  ) latest;
  IF target_action = ''approved'' AND approval_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_already_approved_by_originator'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''revoked'' AND approval_action IS DISTINCT FROM ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_has_no_active_originator_approval'' USING ERRCODE = ''55000'';
  END IF;
  INSERT INTO funding_program_concept_approval_events
    (candidate_owner_organization_id, concept_id, version, snapshot_sha256,
     organization_id, actor_principal_id, action, idempotency_key,
     request_fingerprint, request_id)
  VALUES
    (target_owner_organization_id, target_concept_id, target_version, target_snapshot_sha256,
     current_org, current_actor, target_action, target_idempotency_key,
     target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted;

  SELECT count(*) INTO total_originators FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
  SELECT count(*) INTO approved_originators FROM (
    SELECT DISTINCT ON (organization_id) organization_id, action
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ) latest WHERE action = ''approved'';

  UPDATE funding_program_concepts
     SET lifecycle_state = CASE
       WHEN total_originators > 0 AND approved_originators = total_originators THEN ''approved''
       ELSE ''awaiting_consent'' END,
         updated_at = now()
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;

  RETURN QUERY SELECT inserted.id, inserted.action, false,
    total_originators > 0 AND approved_originators = total_originators;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) FROM PUBLIC;

GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime;
REVOKE UPDATE (title, concept, source_need_ids, lifecycle_state, version, updated_at) ON funding_program_concepts FROM opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) TO opengrant_runtime;
);
CREATE UNIQUE INDEX funding_program_concepts_tenant_idempotency_idx
  ON funding_program_concepts(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE funding_program_concept_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept_snapshot jsonb NOT NULL CHECK (jsonb_typeof(concept_snapshot) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) BETWEEN 2 AND 30),
  source_organization_ids uuid[] NOT NULL CHECK (cardinality(source_organization_ids) BETWEEN 1 AND 30),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, concept_id, version),
  UNIQUE (organization_id, concept_id, version, snapshot_sha256)
);

CREATE TABLE funding_program_concept_originators (
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  originator_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_owner_organization_id, concept_id, originator_organization_id),
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT
);

CREATE TABLE funding_program_concept_approval_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('approved', 'revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, concept_id, version, snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT
);

CREATE INDEX funding_program_concept_approvals_latest_idx
  ON funding_program_concept_approval_events(candidate_owner_organization_id, concept_id,
    version, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_concept_revisions_owner_read
  ON funding_program_concept_revisions FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_revisions_owner_insert
  ON funding_program_concept_revisions FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_originators_owner_read
  ON funding_program_concept_originators FOR SELECT USING (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_originators_owner_insert
  ON funding_program_concept_originators FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_approvals_originator_read
  ON funding_program_concept_approval_events FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_funding_program_concept_revision_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_revision_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_revision_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_revision_immutable();

CREATE FUNCTION guard_funding_program_concept_approval_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_approval_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_approval_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_approval_events
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_approval_immutable();

CREATE FUNCTION record_funding_program_concept_approval(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  target_version integer,
  target_snapshot_sha256 text,
  target_action text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(event_id uuid, approval_action text, replayed boolean, all_originators_approved boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  prior funding_program_concept_approval_events%ROWTYPE;
  candidate funding_program_concepts%ROWTYPE;
  revision funding_program_concept_revisions%ROWTYPE;
  inserted funding_program_concept_approval_events%ROWTYPE;
  total_originators integer;
  approved_originators integer;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'', ''admin'')) THEN
    RAISE EXCEPTION ''originator_admin_approval_required'' USING ERRCODE = ''42501'';
  END IF;
  IF target_action NOT IN (''approved'', ''revoked'')
     OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_request_fingerprint !~ ''^[a-f0-9]{64}$'' THEN
    RAISE EXCEPTION ''invalid_candidate_approval_request'' USING ERRCODE = ''22023'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));
  SELECT * INTO prior FROM funding_program_concept_approval_events
   WHERE idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior.organization_id <> current_org
       OR prior.request_fingerprint <> target_request_fingerprint
       OR prior.action <> target_action
       OR prior.version <> target_version
       OR prior.snapshot_sha256 <> target_snapshot_sha256 THEN
      RAISE EXCEPTION ''candidate_approval_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    SELECT count(*) INTO total_originators FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
    SELECT count(*) INTO approved_originators FROM (
      SELECT DISTINCT ON (organization_id) organization_id, action
        FROM funding_program_concept_approval_events
       WHERE candidate_owner_organization_id = target_owner_organization_id
         AND concept_id = target_concept_id AND version = target_version
       ORDER BY organization_id, created_at DESC, id DESC
    ) latest WHERE action = ''approved'';
    RETURN QUERY SELECT prior.id, prior.action, true, total_originators > 0 AND approved_originators = total_originators;
    RETURN;
  END IF;
  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;
  IF NOT FOUND OR candidate.lifecycle_state NOT IN (''awaiting_consent'', ''approved'')
     OR candidate.version <> target_version THEN
    RAISE EXCEPTION ''candidate_revision_not_approvable'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id AND concept_id = target_concept_id
     AND version = target_version AND snapshot_sha256 = target_snapshot_sha256;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_revision_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM funding_program_concept_originators o
    WHERE o.candidate_owner_organization_id = target_owner_organization_id
      AND o.concept_id = target_concept_id AND o.originator_organization_id = current_org) THEN
    RAISE EXCEPTION ''organization_is_not_a_candidate_originator'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO approval_action FROM (
    SELECT action FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
       AND organization_id = current_org
     ORDER BY created_at DESC, id DESC LIMIT 1
  ) latest;
  IF target_action = ''approved'' AND approval_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_already_approved_by_originator'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''revoked'' AND approval_action IS DISTINCT FROM ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_has_no_active_originator_approval'' USING ERRCODE = ''55000'';
  END IF;
  INSERT INTO funding_program_concept_approval_events
    (candidate_owner_organization_id, concept_id, version, snapshot_sha256,
     organization_id, actor_principal_id, action, idempotency_key,
     request_fingerprint, request_id)
  VALUES
    (target_owner_organization_id, target_concept_id, target_version, target_snapshot_sha256,
     current_org, current_actor, target_action, target_idempotency_key,
     target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted;

  SELECT count(*) INTO total_originators FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
  SELECT count(*) INTO approved_originators FROM (
    SELECT DISTINCT ON (organization_id) organization_id, action
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ) latest WHERE action = ''approved'';

  RETURN QUERY SELECT inserted.id, inserted.action, false,
    total_originators > 0 AND approved_originators = total_originators;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) FROM PUBLIC;


DO $concept_governor$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_concept_governor') THEN
    CREATE ROLE opengrant_concept_governor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  ELSE
    ALTER ROLE opengrant_concept_governor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END
$concept_governor$;

GRANT USAGE, CREATE ON SCHEMA public TO opengrant_concept_governor;
GRANT SELECT ON organization_memberships, funding_program_concepts,
  funding_program_concept_revisions, funding_program_concept_originators,
  funding_program_concept_approval_events TO opengrant_concept_governor;
GRANT INSERT ON funding_program_concept_approval_events TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid)
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
GRANT UPDATE (lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;

CREATE FUNCTION get_funding_program_concept_approval_summary(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  target_version integer
) RETURNS TABLE(total_originators integer, approved_originators integer, pending_originators integer, approvals jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  WITH originators AS (
    SELECT originator_organization_id
      FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id
  ), latest AS (
    SELECT DISTINCT ON (organization_id) organization_id, action, actor_principal_id, created_at
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ), state AS (
    SELECT o.originator_organization_id,
           l.action, l.actor_principal_id, l.created_at
      FROM originators o LEFT JOIN latest l
        ON l.organization_id = o.originator_organization_id
  )
  SELECT count(*)::int,
         count(*) FILTER (WHERE action = ''approved'')::int,
         count(*) FILTER (WHERE action IS DISTINCT FROM ''approved'')::int,
         COALESCE(jsonb_agg(jsonb_build_object(
           ''organizationId'', originator_organization_id,
           ''status'', CASE WHEN action = ''approved'' THEN ''approved'' ELSE ''pending'' END,
           ''actorPrincipalId'', actor_principal_id,
           ''decidedAt'', created_at
         ) ORDER BY originator_organization_id), ''[]''::jsonb)
    FROM state;
';
REVOKE ALL ON FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer) FROM PUBLIC;
ALTER FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer)
  OWNER TO opengrant_concept_governor;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid)
  TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer)
  TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime;
'
     OR target_idempotency_key IS NULL THEN
    RAISE EXCEPTION ''invalid_candidate_approval_request'' USING ERRCODE = ''22023'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));
  SELECT * INTO prior FROM funding_program_concept_approval_events
   WHERE idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior.organization_id <> current_org
       OR prior.request_fingerprint <> target_request_fingerprint
       OR prior.action <> target_action
       OR prior.version <> target_version
       OR prior.snapshot_sha256 <> target_snapshot_sha256 THEN
      RAISE EXCEPTION ''candidate_approval_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    SELECT count(*) INTO total_originators FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
    SELECT count(*) INTO approved_originators FROM (
      SELECT DISTINCT ON (organization_id) organization_id, action
        FROM funding_program_concept_approval_events
       WHERE candidate_owner_organization_id = target_owner_organization_id
         AND concept_id = target_concept_id AND version = target_version
       ORDER BY organization_id, created_at DESC, id DESC
    ) latest WHERE action = ''approved'';
    RETURN QUERY SELECT prior.id, prior.action, true, total_originators > 0 AND approved_originators = total_originators;
    RETURN;
  END IF;
  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;
  IF NOT FOUND OR candidate.lifecycle_state NOT IN (''awaiting_consent'', ''approved'')
     OR candidate.version <> target_version THEN
    RAISE EXCEPTION ''candidate_revision_not_approvable'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id AND concept_id = target_concept_id
     AND version = target_version AND snapshot_sha256 = target_snapshot_sha256;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_revision_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM funding_program_concept_originators o
    WHERE o.candidate_owner_organization_id = target_owner_organization_id
      AND o.concept_id = target_concept_id AND o.originator_organization_id = current_org) THEN
    RAISE EXCEPTION ''organization_is_not_a_candidate_originator'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO approval_action FROM (
    SELECT action FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
       AND organization_id = current_org
     ORDER BY created_at DESC, id DESC LIMIT 1
  ) latest;
  IF target_action = ''approved'' AND approval_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_already_approved_by_originator'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''revoked'' AND approval_action IS DISTINCT FROM ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_has_no_active_originator_approval'' USING ERRCODE = ''55000'';
  END IF;
  INSERT INTO funding_program_concept_approval_events
    (candidate_owner_organization_id, concept_id, version, snapshot_sha256,
     organization_id, actor_principal_id, action, idempotency_key,
     request_fingerprint, request_id)
  VALUES
    (target_owner_organization_id, target_concept_id, target_version, target_snapshot_sha256,
     current_org, current_actor, target_action, target_idempotency_key,
     target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted;

  SELECT count(*) INTO total_originators FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
  SELECT count(*) INTO approved_originators FROM (
    SELECT DISTINCT ON (organization_id) organization_id, action
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ) latest WHERE action = ''approved'';

  RETURN QUERY SELECT inserted.id, inserted.action, false,
    total_originators > 0 AND approved_originators = total_originators;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) FROM PUBLIC;

GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) TO opengrant_runtime;
);
CREATE UNIQUE INDEX funding_program_concepts_tenant_idempotency_idx
  ON funding_program_concepts(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE funding_program_concept_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept_snapshot jsonb NOT NULL CHECK (jsonb_typeof(concept_snapshot) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) BETWEEN 2 AND 30),
  source_organization_ids uuid[] NOT NULL CHECK (cardinality(source_organization_ids) BETWEEN 1 AND 30),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, concept_id, version),
  UNIQUE (organization_id, concept_id, version, snapshot_sha256)
);

CREATE TABLE funding_program_concept_originators (
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  originator_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_owner_organization_id, concept_id, originator_organization_id),
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT
);

CREATE TABLE funding_program_concept_approval_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('approved', 'revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, concept_id, version, snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT
);

CREATE INDEX funding_program_concept_approvals_latest_idx
  ON funding_program_concept_approval_events(candidate_owner_organization_id, concept_id,
    version, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_originators FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_approval_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_concept_revisions_owner_read
  ON funding_program_concept_revisions FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_revisions_owner_insert
  ON funding_program_concept_revisions FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_originators_owner_read
  ON funding_program_concept_originators FOR SELECT USING (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY funding_program_concept_originators_owner_insert
  ON funding_program_concept_originators FOR INSERT WITH CHECK (
    candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = candidate_owner_organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor'))
  );

CREATE POLICY funding_program_concept_approvals_originator_read
  ON funding_program_concept_approval_events FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );

CREATE FUNCTION guard_funding_program_concept_revision_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_revision_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_revision_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_revision_immutable();

CREATE FUNCTION guard_funding_program_concept_approval_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''funding_program_concept_approval_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_concept_approval_immutable
  BEFORE UPDATE OR DELETE ON funding_program_concept_approval_events
  FOR EACH ROW EXECUTE FUNCTION guard_funding_program_concept_approval_immutable();

CREATE FUNCTION record_funding_program_concept_approval(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  target_version integer,
  target_snapshot_sha256 text,
  target_action text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(event_id uuid, approval_action text, replayed boolean, all_originators_approved boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  prior funding_program_concept_approval_events%ROWTYPE;
  candidate funding_program_concepts%ROWTYPE;
  revision funding_program_concept_revisions%ROWTYPE;
  inserted funding_program_concept_approval_events%ROWTYPE;
  total_originators integer;
  approved_originators integer;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'', ''admin'')) THEN
    RAISE EXCEPTION ''originator_admin_approval_required'' USING ERRCODE = ''42501'';
  END IF;
  IF target_action NOT IN (''approved'', ''revoked'')
     OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_request_fingerprint !~ ''^[a-f0-9]{64}$'' THEN
    RAISE EXCEPTION ''invalid_candidate_approval_request'' USING ERRCODE = ''22023'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));
  SELECT * INTO prior FROM funding_program_concept_approval_events
   WHERE idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior.organization_id <> current_org
       OR prior.request_fingerprint <> target_request_fingerprint
       OR prior.action <> target_action
       OR prior.version <> target_version
       OR prior.snapshot_sha256 <> target_snapshot_sha256 THEN
      RAISE EXCEPTION ''candidate_approval_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    SELECT count(*) INTO total_originators FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
    SELECT count(*) INTO approved_originators FROM (
      SELECT DISTINCT ON (organization_id) organization_id, action
        FROM funding_program_concept_approval_events
       WHERE candidate_owner_organization_id = target_owner_organization_id
         AND concept_id = target_concept_id AND version = target_version
       ORDER BY organization_id, created_at DESC, id DESC
    ) latest WHERE action = ''approved'';
    RETURN QUERY SELECT prior.id, prior.action, true, total_originators > 0 AND approved_originators = total_originators;
    RETURN;
  END IF;
  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;
  IF NOT FOUND OR candidate.lifecycle_state NOT IN (''awaiting_consent'', ''approved'')
     OR candidate.version <> target_version THEN
    RAISE EXCEPTION ''candidate_revision_not_approvable'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id AND concept_id = target_concept_id
     AND version = target_version AND snapshot_sha256 = target_snapshot_sha256;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_revision_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM funding_program_concept_originators o
    WHERE o.candidate_owner_organization_id = target_owner_organization_id
      AND o.concept_id = target_concept_id AND o.originator_organization_id = current_org) THEN
    RAISE EXCEPTION ''organization_is_not_a_candidate_originator'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO approval_action FROM (
    SELECT action FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
       AND organization_id = current_org
     ORDER BY created_at DESC, id DESC LIMIT 1
  ) latest;
  IF target_action = ''approved'' AND approval_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_already_approved_by_originator'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''revoked'' AND approval_action IS DISTINCT FROM ''approved'' THEN
    RAISE EXCEPTION ''candidate_revision_has_no_active_originator_approval'' USING ERRCODE = ''55000'';
  END IF;
  INSERT INTO funding_program_concept_approval_events
    (candidate_owner_organization_id, concept_id, version, snapshot_sha256,
     organization_id, actor_principal_id, action, idempotency_key,
     request_fingerprint, request_id)
  VALUES
    (target_owner_organization_id, target_concept_id, target_version, target_snapshot_sha256,
     current_org, current_actor, target_action, target_idempotency_key,
     target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted;

  SELECT count(*) INTO total_originators FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id = target_owner_organization_id AND concept_id = target_concept_id;
  SELECT count(*) INTO approved_originators FROM (
    SELECT DISTINCT ON (organization_id) organization_id, action
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ) latest WHERE action = ''approved'';

  RETURN QUERY SELECT inserted.id, inserted.action, false,
    total_originators > 0 AND approved_originators = total_originators;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) FROM PUBLIC;


DO $concept_governor$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_concept_governor') THEN
    CREATE ROLE opengrant_concept_governor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  ELSE
    ALTER ROLE opengrant_concept_governor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END
$concept_governor$;

GRANT USAGE, CREATE ON SCHEMA public TO opengrant_concept_governor;
GRANT SELECT ON organization_memberships, funding_program_concepts,
  funding_program_concept_revisions, funding_program_concept_originators,
  funding_program_concept_approval_events TO opengrant_concept_governor;
GRANT INSERT ON funding_program_concept_approval_events TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid)
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;

CREATE FUNCTION get_funding_program_concept_approval_summary(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  target_version integer
) RETURNS TABLE(total_originators integer, approved_originators integer, pending_originators integer, approvals jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  WITH originators AS (
    SELECT originator_organization_id
      FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id
  ), latest AS (
    SELECT DISTINCT ON (organization_id) organization_id, action, actor_principal_id, created_at
      FROM funding_program_concept_approval_events
     WHERE candidate_owner_organization_id = target_owner_organization_id
       AND concept_id = target_concept_id AND version = target_version
     ORDER BY organization_id, created_at DESC, id DESC
  ), state AS (
    SELECT o.originator_organization_id,
           l.action, l.actor_principal_id, l.created_at
      FROM originators o LEFT JOIN latest l
        ON l.organization_id = o.originator_organization_id
  )
  SELECT count(*)::int,
         count(*) FILTER (WHERE action = ''approved'')::int,
         count(*) FILTER (WHERE action IS DISTINCT FROM ''approved'')::int,
         COALESCE(jsonb_agg(jsonb_build_object(
           ''organizationId'', originator_organization_id,
           ''status'', CASE WHEN action = ''approved'' THEN ''approved'' ELSE ''pending'' END,
           ''actorPrincipalId'', actor_principal_id,
           ''decidedAt'', created_at
         ) ORDER BY originator_organization_id), ''[]''::jsonb)
    FROM state;
';
REVOKE ALL ON FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer) FROM PUBLIC;
ALTER FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer)
  OWNER TO opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid)
  TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer)
  TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime;
