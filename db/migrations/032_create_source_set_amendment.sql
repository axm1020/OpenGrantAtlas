-- Return the current revision and server-derived source ownership only after access checks.
CREATE FUNCTION get_funding_program_concept_source_amendment_context(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  expected_base_version integer,
  expected_base_snapshot_sha256 text,
  proposed_source_need_ids uuid[]
) RETURNS TABLE(
  current_title text,
  current_concept_snapshot jsonb,
  current_source_need_ids uuid[],
  current_source_organization_ids uuid[],
  current_version integer,
  current_snapshot_sha256 text,
  source_need_organizations jsonb
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  candidate funding_program_concepts%ROWTYPE;
  current_revision funding_program_concept_revisions%ROWTYPE;
  valid_need_count integer;
  derived_current_originators uuid[];
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS DISTINCT FROM target_owner_organization_id
     OR current_actor IS NULL
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'',''admin'',''editor'')) THEN
    RAISE EXCEPTION ''candidate_source_amendment_editor_required'' USING ERRCODE = ''42501'';
  END IF;
  IF expected_base_version IS NULL OR expected_base_version < 1
     OR expected_base_snapshot_sha256 IS NULL OR expected_base_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR proposed_source_need_ids IS NULL OR cardinality(proposed_source_need_ids) NOT BETWEEN 2 AND 30
     OR array_position(proposed_source_need_ids, NULL) IS NOT NULL
     OR uuid_array_has_duplicates(proposed_source_need_ids) THEN
    RAISE EXCEPTION ''invalid_candidate_source_amendment_request'' USING ERRCODE = ''22023'';
  END IF;

  SELECT * INTO candidate FROM funding_program_concepts c
   WHERE c.organization_id = target_owner_organization_id AND c.id = target_concept_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_source_amendment_candidate_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  IF candidate.version <> expected_base_version THEN
    RAISE EXCEPTION ''candidate_source_amendment_stale_base_version'' USING ERRCODE = ''40001'';
  END IF;
  IF candidate.lifecycle_state NOT IN (''awaiting_consent'',''approved'') THEN
    RAISE EXCEPTION ''candidate_source_amendment_candidate_not_editable'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO current_revision FROM funding_program_concept_revisions r
   WHERE r.organization_id = target_owner_organization_id
     AND r.concept_id = target_concept_id
     AND r.version = expected_base_version
     AND r.snapshot_sha256 = expected_base_snapshot_sha256;
  IF NOT FOUND OR
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(current_revision.source_need_ids) AS current_ids(source_id))
       IS DISTINCT FROM
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(candidate.source_need_ids) AS candidate_ids(source_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_base_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(current_revision.source_need_ids) AS current_ids(source_id))
     IS NOT DISTINCT FROM
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(proposed_source_need_ids) AS proposed_ids(source_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_no_source_change'' USING ERRCODE = ''22023'';
  END IF;

  SELECT count(*) INTO valid_need_count
    FROM unfunded_needs n
   WHERE n.id = ANY(proposed_source_need_ids)
     AND n.status = ''submitted''
     AND EXISTS (SELECT 1 FROM need_evidence e
       WHERE e.organization_id = n.organization_id AND e.need_id = n.id
         AND e.review_status = ''verified'');
  IF valid_need_count <> cardinality(proposed_source_need_ids) THEN
    RAISE EXCEPTION ''candidate_source_amendment_requires_submitted_verified_needs'' USING ERRCODE = ''55000'';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unfunded_needs n
     WHERE n.id = ANY(proposed_source_need_ids)
       AND n.organization_id <> target_owner_organization_id
       AND NOT EXISTS (
         SELECT 1 FROM need_sharing_consent_current consent
          WHERE consent.source_organization_id = n.organization_id
            AND consent.need_id = n.id
            AND consent.action = ''granted''
            AND consent.expires_at > now()
            AND (
              consent.sharing_scope = ''public''
              OR (
                consent.sharing_scope = ''consortium''
                AND target_owner_organization_id = ANY(consent.audience_organization_ids)
                AND EXISTS (
                  SELECT 1 FROM need_consortium_invitation_current invitation
                   WHERE invitation.source_organization_id = n.organization_id
                     AND invitation.need_id = n.id
                     AND invitation.consent_event_id = consent.consent_event_id
                     AND invitation.recipient_organization_id = target_owner_organization_id
                     AND invitation.action = ''accepted''
                     AND invitation.invitation_expires_at > now()
                )
              )
            )
       )
  ) THEN
    RAISE EXCEPTION ''candidate_source_amendment_consent_or_invitation_required'' USING ERRCODE = ''55000'';
  END IF;

  SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id)
    INTO derived_current_originators
    FROM unfunded_needs n WHERE n.id = ANY(current_revision.source_need_ids);
  IF derived_current_originators IS DISTINCT FROM
     (SELECT array_agg(originator_id ORDER BY originator_id)
        FROM unnest(current_revision.source_organization_ids) AS current_originators(originator_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_originator_integrity_failure'' USING ERRCODE = ''55000'';
  END IF;

  RETURN QUERY
  WITH source_ids AS (
    SELECT DISTINCT source_need_id
      FROM unnest(current_revision.source_need_ids || proposed_source_need_ids) AS all_sources(source_need_id)
  )
  SELECT current_revision.title, current_revision.concept_snapshot,
         current_revision.source_need_ids, current_revision.source_organization_ids,
         current_revision.version, current_revision.snapshot_sha256,
         COALESCE(jsonb_agg(jsonb_build_object(
           ''needId'', n.id, ''organizationId'', n.organization_id
         ) ORDER BY n.id), ''[]''::jsonb)
    FROM source_ids s
    JOIN unfunded_needs n ON n.id = s.source_need_id
   GROUP BY current_revision.title, current_revision.concept_snapshot,
            current_revision.source_need_ids, current_revision.source_organization_ids,
            current_revision.version, current_revision.snapshot_sha256;
END;
';

REVOKE ALL ON FUNCTION get_funding_program_concept_source_amendment_context(uuid, uuid, integer, text, uuid[]) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION get_funding_program_concept_source_amendment_context(uuid, uuid, integer, text, uuid[])
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;

-- Create an immutable amendment proposal from database-derived source ownership.
CREATE FUNCTION create_funding_program_concept_source_amendment(
  target_owner_organization_id uuid,
  target_concept_id uuid,
  expected_base_version integer,
  expected_base_snapshot_sha256 text,
  proposed_source_need_ids uuid[],
  expected_source_organization_ids uuid[],
  amendment_reason text,
  amendment_snapshot_sha256 text,
  replacement_revision_snapshot_sha256 text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(
  amendment_id uuid,
  snapshot_sha256 text,
  revision_snapshot_sha256 text,
  proposed_source_organization_ids uuid[],
  amendment_status text,
  replayed boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  candidate funding_program_concepts%ROWTYPE;
  current_revision funding_program_concept_revisions%ROWTYPE;
  prior_amendment funding_program_concept_source_amendments%ROWTYPE;
  inserted_amendment funding_program_concept_source_amendments%ROWTYPE;
  derived_originator_ids uuid[];
  current_originator_ids uuid[];
  valid_need_count integer;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS DISTINCT FROM target_owner_organization_id
     OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'',''admin'',''editor'')) THEN
    RAISE EXCEPTION ''candidate_source_amendment_editor_required'' USING ERRCODE = ''42501'';
  END IF;
  IF target_concept_id IS NULL OR expected_base_version IS NULL OR expected_base_version < 1
     OR expected_base_snapshot_sha256 IS NULL OR expected_base_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR proposed_source_need_ids IS NULL OR cardinality(proposed_source_need_ids) NOT BETWEEN 2 AND 30
     OR array_position(proposed_source_need_ids, NULL) IS NOT NULL
     OR uuid_array_has_duplicates(proposed_source_need_ids)
     OR expected_source_organization_ids IS NULL
     OR cardinality(expected_source_organization_ids) NOT BETWEEN 1 AND 30
     OR array_position(expected_source_organization_ids, NULL) IS NOT NULL
     OR uuid_array_has_duplicates(expected_source_organization_ids)
     OR amendment_reason IS NULL OR length(trim(amendment_reason)) NOT BETWEEN 20 AND 2000
     OR amendment_snapshot_sha256 IS NULL OR amendment_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR replacement_revision_snapshot_sha256 IS NULL OR replacement_revision_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_idempotency_key IS NULL
     OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ ''^[a-f0-9]{64}$'' THEN
    RAISE EXCEPTION ''invalid_candidate_source_amendment_request'' USING ERRCODE = ''22023'';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || target_owner_organization_id::text || '':'' || target_concept_id::text, 0
  ));

  SELECT * INTO prior_amendment
    FROM funding_program_concept_source_amendments
   WHERE candidate_owner_organization_id = target_owner_organization_id
     AND idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior_amendment.concept_id <> target_concept_id
       OR prior_amendment.request_fingerprint <> target_request_fingerprint THEN
      RAISE EXCEPTION ''candidate_source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    RETURN QUERY SELECT prior_amendment.id, prior_amendment.snapshot_sha256,
      prior_amendment.revision_snapshot_sha256, prior_amendment.proposed_source_organization_ids,
      prior_amendment.status, true;
    RETURN;
  END IF;

  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = target_owner_organization_id AND id = target_concept_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_source_amendment_candidate_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  IF candidate.version <> expected_base_version THEN
    RAISE EXCEPTION ''candidate_source_amendment_stale_base_version'' USING ERRCODE = ''40001'';
  END IF;
  IF candidate.lifecycle_state NOT IN (''awaiting_consent'',''approved'') THEN
    RAISE EXCEPTION ''candidate_source_amendment_candidate_not_editable'' USING ERRCODE = ''55000'';
  END IF;

  SELECT * INTO current_revision FROM funding_program_concept_revisions r
   WHERE r.organization_id = target_owner_organization_id
     AND r.concept_id = target_concept_id
     AND r.version = expected_base_version
     AND r.snapshot_sha256 = expected_base_snapshot_sha256;
  IF NOT FOUND OR
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(current_revision.source_need_ids) AS current_ids(source_id))
       IS DISTINCT FROM
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(candidate.source_need_ids) AS candidate_ids(source_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_base_snapshot_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  IF (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(current_revision.source_need_ids) AS current_ids(source_id))
     IS NOT DISTINCT FROM
     (SELECT array_agg(source_id ORDER BY source_id) FROM unnest(proposed_source_need_ids) AS proposed_ids(source_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_no_source_change'' USING ERRCODE = ''22023'';
  END IF;

  SELECT count(*) INTO valid_need_count
    FROM unfunded_needs n
   WHERE n.id = ANY(proposed_source_need_ids)
     AND n.status = ''submitted''
     AND EXISTS (SELECT 1 FROM need_evidence e
       WHERE e.organization_id = n.organization_id AND e.need_id = n.id
         AND e.review_status = ''verified'');
  IF valid_need_count <> cardinality(proposed_source_need_ids) THEN
    RAISE EXCEPTION ''candidate_source_amendment_requires_submitted_verified_needs'' USING ERRCODE = ''55000'';
  END IF;

  SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id)
    INTO derived_originator_ids
    FROM unfunded_needs n WHERE n.id = ANY(proposed_source_need_ids);
  SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id)
    INTO current_originator_ids
    FROM unfunded_needs n WHERE n.id = ANY(current_revision.source_need_ids);
  IF derived_originator_ids IS NULL OR cardinality(derived_originator_ids) = 0
     OR current_originator_ids IS DISTINCT FROM
       (SELECT array_agg(originator_id ORDER BY originator_id)
          FROM unnest(current_revision.source_organization_ids) AS current_originators(originator_id)) THEN
    RAISE EXCEPTION ''candidate_source_amendment_originator_integrity_failure'' USING ERRCODE = ''55000'';
  END IF;
  IF derived_originator_ids IS DISTINCT FROM expected_source_organization_ids THEN
    RAISE EXCEPTION ''candidate_source_amendment_originator_snapshot_race'' USING ERRCODE = ''40001'';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM unnest(proposed_source_need_ids) source_need(source_need_id)
      JOIN unfunded_needs n ON n.id = source_need.source_need_id
     WHERE n.organization_id <> target_owner_organization_id
       AND NOT EXISTS (
         SELECT 1 FROM need_sharing_consent_current consent
          WHERE consent.source_organization_id = n.organization_id
            AND consent.need_id = n.id
            AND consent.action = ''granted''
            AND consent.expires_at > now()
            AND (
              consent.sharing_scope = ''public''
              OR (
                consent.sharing_scope = ''consortium''
                AND target_owner_organization_id = ANY(consent.audience_organization_ids)
                AND EXISTS (
                  SELECT 1 FROM need_consortium_invitation_current invitation
                   WHERE invitation.source_organization_id = n.organization_id
                     AND invitation.need_id = n.id
                     AND invitation.consent_event_id = consent.consent_event_id
                     AND invitation.recipient_organization_id = target_owner_organization_id
                     AND invitation.action = ''accepted''
                     AND invitation.invitation_expires_at > now()
                )
              )
            )
       )
  ) THEN
    RAISE EXCEPTION ''candidate_source_amendment_consent_or_invitation_required'' USING ERRCODE = ''55000'';
  END IF;

  UPDATE funding_program_concept_source_amendments
     SET status = ''superseded'', updated_at = now()
   WHERE candidate_owner_organization_id = target_owner_organization_id
     AND concept_id = target_concept_id AND status = ''pending''
     AND base_version <> candidate.version;

  INSERT INTO funding_program_concept_source_amendments
    (candidate_owner_organization_id, concept_id, base_version, base_snapshot_sha256,
     proposed_source_need_ids, proposed_source_organization_ids, title_snapshot,
     concept_snapshot, reason, snapshot_sha256, revision_snapshot_sha256,
     created_by, idempotency_key, request_fingerprint, request_id)
  VALUES
    (target_owner_organization_id, target_concept_id, expected_base_version,
     expected_base_snapshot_sha256, proposed_source_need_ids, derived_originator_ids,
     current_revision.title, current_revision.concept_snapshot, trim(amendment_reason),
     amendment_snapshot_sha256, replacement_revision_snapshot_sha256,
     current_actor, target_idempotency_key, target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted_amendment;

  RETURN QUERY SELECT inserted_amendment.id, inserted_amendment.snapshot_sha256,
    inserted_amendment.revision_snapshot_sha256, inserted_amendment.proposed_source_organization_ids,
    inserted_amendment.status, false;
END;
';

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid, uuid, integer, text, uuid[], uuid[], text, text, text, uuid, text, uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid, uuid, integer, text, uuid[], uuid[], text, text, text, uuid, text, uuid)
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
