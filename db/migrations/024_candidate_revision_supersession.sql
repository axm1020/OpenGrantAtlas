-- Immutable candidate revision supersession with fresh unanimous originator approval.
-- Source-need membership is intentionally immutable in this first revision API:
-- changing the represented originators requires a separately governed source-set amendment.

ALTER TABLE funding_program_concept_revisions
  ADD COLUMN idempotency_key uuid,
  ADD COLUMN request_fingerprint text,
  ADD CONSTRAINT funding_program_concept_revisions_idempotency_pair_check
    CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)),
  ADD CONSTRAINT funding_program_concept_revisions_request_fingerprint_check
    CHECK (request_fingerprint IS NULL OR request_fingerprint ~ '^[a-f0-9]{64}$');

CREATE UNIQUE INDEX funding_program_concept_revisions_idempotency_idx
  ON funding_program_concept_revisions(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

GRANT SELECT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT INSERT ON funding_program_concept_revisions TO opengrant_concept_governor;
GRANT UPDATE (title, concept, version, lifecycle_state, updated_at)
  ON funding_program_concepts TO opengrant_concept_governor;

CREATE FUNCTION revise_funding_program_concept(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  expected_version integer,
  replacement_title text,
  replacement_concept jsonb,
  replacement_snapshot_sha256 text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(revision_id uuid, revision_version integer, snapshot_sha256 text, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  candidate funding_program_concepts%ROWTYPE;
  prior_revision funding_program_concept_revisions%ROWTYPE;
  current_revision funding_program_concept_revisions%ROWTYPE;
  access_state record;
  next_version integer;
  inserted_revision funding_program_concept_revisions%ROWTYPE;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS DISTINCT FROM target_owner_organization_id
     OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (
       SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = current_org
          AND m.principal_id = current_actor
          AND m.role IN (''owner'', ''admin'', ''editor'')
     ) THEN
    RAISE EXCEPTION ''candidate_revision_editor_required'' USING ERRCODE = ''42501'';
  END IF;
  IF expected_version IS NULL OR expected_version < 1
     OR replacement_title IS NULL OR length(trim(replacement_title)) NOT BETWEEN 8 AND 240
     OR replacement_concept IS NULL OR jsonb_typeof(replacement_concept) <> ''object''
     OR octet_length(replacement_concept::text) > 50000
     OR replacement_snapshot_sha256 IS NULL OR replacement_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_idempotency_key IS NULL
     OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ ''^[a-f0-9]{64}$'' THEN
    RAISE EXCEPTION ''invalid_candidate_revision_request'' USING ERRCODE = ''22023'';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));

  SELECT * INTO prior_revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id
     AND idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior_revision.request_fingerprint IS DISTINCT FROM target_request_fingerprint
       OR prior_revision.concept_id <> target_concept_id THEN
      RAISE EXCEPTION ''candidate_revision_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    RETURN QUERY SELECT prior_revision.id, prior_revision.version,
      prior_revision.snapshot_sha256, true;
    RETURN;
  END IF;

  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_revision_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  IF candidate.version <> expected_version THEN
    RAISE EXCEPTION ''candidate_revision_stale_expected_version'' USING ERRCODE = ''40001'';
  END IF;
  IF candidate.lifecycle_state NOT IN (''awaiting_consent'', ''approved'') THEN
    RAISE EXCEPTION ''candidate_revision_lifecycle_not_editable'' USING ERRCODE = ''55000'';
  END IF;

  SELECT * INTO current_revision FROM funding_program_concept_revisions
   WHERE organization_id = target_owner_organization_id
     AND concept_id = target_concept_id AND version = expected_version;
  IF NOT FOUND OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
    RAISE EXCEPTION ''candidate_revision_source_set_integrity_failure'' USING ERRCODE = ''55000'';
  END IF;

  SELECT * INTO access_state FROM get_funding_program_concept_approval_summary(
    target_owner_organization_id, target_concept_id, expected_version
  );
  IF access_state.source_access_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION ''candidate_source_consent_or_evidence_no_longer_active'' USING ERRCODE = ''55000'';
  END IF;

  next_version := expected_version + 1;
  INSERT INTO funding_program_concept_revisions
    (organization_id, concept_id, version, title, concept_snapshot,
     source_need_ids, source_organization_ids, snapshot_sha256, created_by,
     idempotency_key, request_fingerprint)
  VALUES
    (target_owner_organization_id, target_concept_id, next_version,
     trim(replacement_title), replacement_concept,
     current_revision.source_need_ids, current_revision.source_organization_ids,
     replacement_snapshot_sha256, current_actor, target_idempotency_key,
     target_request_fingerprint)
  RETURNING * INTO inserted_revision;

  UPDATE funding_program_concepts
     SET title = trim(replacement_title),
         concept = replacement_concept,
         version = next_version,
         lifecycle_state = ''awaiting_consent'',
         updated_at = now()
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id;

  RETURN QUERY SELECT inserted_revision.id, inserted_revision.version,
    inserted_revision.snapshot_sha256, false;
END;
';

REVOKE ALL ON FUNCTION revise_funding_program_concept(uuid, uuid, integer, text, jsonb, text, uuid, text, uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION revise_funding_program_concept(uuid, uuid, integer, text, jsonb, text, uuid, text, uuid)
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION revise_funding_program_concept(uuid, uuid, integer, text, jsonb, text, uuid, text, uuid)
  TO opengrant_runtime;
