-- Transactional, immutable source-set amendment governance.
CREATE TABLE funding_program_concept_source_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  base_version integer NOT NULL CHECK (base_version > 0),
  base_snapshot_sha256 text NOT NULL CHECK (base_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  proposed_source_need_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_need_ids) BETWEEN 2 AND 30),
  proposed_source_organization_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_organization_ids) BETWEEN 1 AND 30),
  proposed_snapshot_sha256 text NOT NULL CHECK (proposed_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_revision_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256
   OR amendment.revision_snapshot_sha256 <> target_revision_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.revision_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256
   OR amendment.revision_snapshot_sha256 <> target_revision_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.revision_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_revision_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_revision_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_revision_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_revision_snapshot_sha256 !~ ''^[a-f0-9]{64} !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
'
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  revision_snapshot_sha256 text NOT NULL CHECK (revision_snapshot_sha256 ~ '^[a-f0-9]{64}
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  revision_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id),
  CHECK ((state = 'approved') = (revision_id IS NOT NULL)),
  CHECK ((state IN ('pending','superseded')) = (decided_at IS NULL))
);
CREATE INDEX funding_program_source_amendments_candidate_idx
  ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amendment_id uuid NOT NULL REFERENCES funding_program_concept_source_amendments(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funding_program_source_amendment_events_latest_idx
  ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_source_amendments_owner_insert
 ON funding_program_concept_source_amendments FOR INSERT WITH CHECK (
 candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND created_by = current_setting('app.principal_id', true)
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = candidate_owner_organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_source_amendment_events_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
 organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin'))
);

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
 RAISE EXCEPTION ''funding_program_source_amendment_event_is_immutable'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

CREATE FUNCTION record_funding_program_concept_source_amendment_approval(
 target_amendment_id uuid,
 target_snapshot_sha256 text,
 target_action text,
 target_idempotency_key uuid,
 target_request_fingerprint text,
 target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_state text, revision_version integer, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
 current_org uuid;
 current_actor text;
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 base_revision funding_program_concept_revisions%ROWTYPE;
 prior_event funding_program_concept_source_amendment_events%ROWTYPE;
 inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 required_count integer;
 approved_count integer;
 rejected_count integer;
 next_version integer;
 new_revision funding_program_concept_revisions%ROWTYPE;
 derived_org_ids uuid[];
BEGIN
 current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
 current_actor := current_setting(''app.principal_id'', true);
 IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
   OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = current_org AND m.principal_id = current_actor AND m.role IN (''owner'',''admin'')) THEN
   RAISE EXCEPTION ''source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
 END IF;
 IF target_action NOT IN (''approved'',''rejected'',''revoked'')
   OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
   OR target_request_fingerprint !~ ''^[a-f0-9]{64}$''
   OR target_idempotency_key IS NULL THEN
   RAISE EXCEPTION ''invalid_source_amendment_approval'' USING ERRCODE = ''22023'';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(''source-amendment:'' || target_amendment_id::text, 0));
 SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events WHERE idempotency_key = target_idempotency_key;
 IF FOUND THEN
   IF prior_event.organization_id <> current_org OR prior_event.request_fingerprint <> target_request_fingerprint
     OR prior_event.action <> target_action OR prior_event.amendment_id <> target_amendment_id
     OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
     RAISE EXCEPTION ''source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
   END IF;
   SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
   SELECT version INTO revision_version FROM funding_program_concept_revisions WHERE id =
     (SELECT revision_id FROM funding_program_concept_source_amendments WHERE id = target_amendment_id);
   RETURN QUERY SELECT prior_event.id, amendment_state, revision_version, true;
   RETURN;
 END IF;
 SELECT * INTO amendment FROM funding_program_concept_source_amendments WHERE id = target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.proposed_snapshot_sha256 <> target_snapshot_sha256 OR amendment.state <> ''pending'' THEN
   RAISE EXCEPTION ''source_amendment_not_pending_or_snapshot_mismatch'' USING ERRCODE = ''55000'';
 END IF;
 IF NOT current_org = ANY(amendment.proposed_source_organization_ids) THEN
   RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> amendment.base_version THEN
   RAISE EXCEPTION ''source_amendment_base_version_is_stale'' USING ERRCODE = ''40001'';
 END IF;
 SELECT * INTO base_revision FROM funding_program_concept_revisions
  WHERE organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id AND version = amendment.base_version
    AND snapshot_sha256 = amendment.base_snapshot_sha256;
 IF NOT FOUND THEN RAISE EXCEPTION ''source_amendment_base_snapshot_not_found'' USING ERRCODE = ''55000''; END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_org_ids
 FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
 IF cardinality(derived_org_ids) IS DISTINCT FROM cardinality(amendment.proposed_source_organization_ids)
   OR derived_org_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
   RAISE EXCEPTION ''source_amendment_originator_set_does_not_match_source_needs'' USING ERRCODE = ''23514'';
 END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) s(need_id)
   LEFT JOIN unfunded_needs n ON n.id = s.need_id
   WHERE n.id IS NULL OR n.status <> ''submitted''
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id = n.organization_id AND e.need_id = n.id AND e.review_status = ''verified'')
    OR (n.organization_id <> amendment.candidate_owner_organization_id AND NOT EXISTS (
      SELECT 1 FROM need_sharing_consent_current c
      WHERE c.source_organization_id = n.organization_id AND c.need_id = n.id AND c.action = ''granted''
       AND c.expires_at > now() AND (
        c.sharing_scope = ''public'' OR (c.sharing_scope = ''consortium''
         AND amendment.candidate_owner_organization_id = ANY(c.audience_organization_ids)
         AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
          WHERE i.source_organization_id = n.organization_id AND i.need_id = n.id
           AND i.consent_event_id = c.consent_event_id AND i.recipient_organization_id = amendment.candidate_owner_organization_id
           AND i.action = ''accepted'' AND i.invitation_expires_at > now()))
       )
    ))
 ) THEN RAISE EXCEPTION ''source_amendment_source_access_or_evidence_invalid'' USING ERRCODE = ''55000''; END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id AND organization_id = current_org
  ORDER BY created_at DESC, id DESC LIMIT 1;
 IF (target_action = ''approved'' AND latest_action = ''approved'')
   OR (target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'')
   OR (target_action = ''rejected'' AND latest_action = ''rejected'') THEN
   RAISE EXCEPTION ''source_amendment_invalid_approval_transition'' USING ERRCODE = ''55000'';
 END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (amendment_id, organization_id, actor_principal_id, snapshot_sha256, action, idempotency_key, request_fingerprint, request_id)
 VALUES (target_amendment_id, current_org, current_actor, target_snapshot_sha256, target_action, target_idempotency_key, target_request_fingerprint, target_request_id)
 RETURNING * INTO inserted_event;
 SELECT count(*) INTO required_count FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''approved'';
 SELECT count(*) INTO rejected_count FROM (
  SELECT DISTINCT ON (organization_id) organization_id, action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id = target_amendment_id ORDER BY organization_id, created_at DESC, id DESC
 ) latest WHERE action = ''rejected'';
 IF rejected_count > 0 THEN
   UPDATE funding_program_concept_source_amendments SET state = ''rejected'', decided_at = now() WHERE id = target_amendment_id;
 ELSIF approved_count = required_count THEN
   next_version := amendment.base_version + 1;
   INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot, source_need_ids, source_organization_ids, snapshot_sha256, created_by)
   VALUES (amendment.candidate_owner_organization_id, amendment.concept_id, next_version,
    base_revision.title, base_revision.concept_snapshot, amendment.proposed_source_need_ids,
    amendment.proposed_source_organization_ids, amendment.proposed_snapshot_sha256, current_actor)
   RETURNING * INTO new_revision;
   UPDATE funding_program_concepts SET source_need_ids = amendment.proposed_source_need_ids,
    title = new_revision.title, concept = new_revision.concept_snapshot, version = next_version,
    lifecycle_state = ''awaiting_consent'', updated_at = now()
   WHERE organization_id = amendment.candidate_owner_organization_id AND id = amendment.concept_id;
   DELETE FROM funding_program_concept_originators WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id;
   INSERT INTO funding_program_concept_originators(candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, unnest(amendment.proposed_source_organization_ids);
   UPDATE funding_program_concept_source_amendments SET state = ''approved'', revision_id = new_revision.id, decided_at = now()
    WHERE id = target_amendment_id;
   UPDATE funding_program_concept_source_amendments SET state = ''superseded'', decided_at = now()
    WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id AND concept_id = amendment.concept_id
      AND id <> target_amendment_id AND state = ''pending'';
 END IF;
 SELECT state INTO amendment_state FROM funding_program_concept_source_amendments WHERE id = target_amendment_id;
 revision_version := next_version;
 RETURN QUERY SELECT inserted_event.id, amendment_state, revision_version, false;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, title, concept, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;
GRANT SELECT, INSERT, DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT SELECT ON unfunded_needs, need_evidence, need_sharing_consent_current, need_consortium_invitation_current, organization_memberships TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_approval(uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
