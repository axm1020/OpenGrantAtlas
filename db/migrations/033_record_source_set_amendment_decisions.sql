-- Record originator decisions and atomically publish a new candidate revision on unanimity.
CREATE FUNCTION record_funding_program_concept_source_amendment_decision(
  target_amendment_id uuid,
  target_snapshot_sha256 text,
  target_action text,
  target_idempotency_key uuid,
  target_request_fingerprint text,
  target_request_id uuid
) RETURNS TABLE(
  event_id uuid,
  decision_action text,
  replayed boolean,
  amendment_status text,
  all_approvers_approved boolean,
  revision_id uuid,
  revision_version integer,
  revision_snapshot_sha256 text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_actor text;
  amendment funding_program_concept_source_amendments%ROWTYPE;
  candidate funding_program_concepts%ROWTYPE;
  prior_event funding_program_concept_source_amendment_events%ROWTYPE;
  inserted_event funding_program_concept_source_amendment_events%ROWTYPE;
  inserted_revision funding_program_concept_revisions%ROWTYPE;
  latest_action text;
  derived_originator_ids uuid[];
  approved_count integer;
  required_count integer;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_actor := current_setting(''app.principal_id'', true);
  IF current_org IS NULL OR current_actor IS NULL OR length(current_actor) = 0
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org AND m.principal_id = current_actor
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''candidate_source_amendment_originator_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  IF target_amendment_id IS NULL
     OR target_snapshot_sha256 IS NULL OR target_snapshot_sha256 !~ ''^[a-f0-9]{64}$''
     OR target_action IS NULL OR target_action NOT IN (''approved'',''rejected'',''revoked'')
     OR target_idempotency_key IS NULL
     OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ ''^[a-f0-9]{64}$'' THEN
    RAISE EXCEPTION ''invalid_candidate_source_amendment_decision'' USING ERRCODE = ''22023'';
  END IF;

  SELECT * INTO amendment FROM funding_program_concept_source_amendments
   WHERE id = target_amendment_id AND snapshot_sha256 = target_snapshot_sha256;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_source_amendment_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''funding-program-concept:'' || amendment.candidate_owner_organization_id::text || '':'' || amendment.concept_id::text, 0
  ));

  SELECT * INTO prior_event FROM funding_program_concept_source_amendment_events
   WHERE idempotency_key = target_idempotency_key;
  IF FOUND THEN
    IF prior_event.organization_id <> current_org
       OR prior_event.request_fingerprint <> target_request_fingerprint
       OR prior_event.action <> target_action
       OR prior_event.amendment_id <> target_amendment_id
       OR prior_event.snapshot_sha256 <> target_snapshot_sha256 THEN
      RAISE EXCEPTION ''candidate_source_amendment_idempotency_key_reused'' USING ERRCODE = ''23505'';
    END IF;
    RETURN QUERY SELECT prior_event.id, prior_event.action, true, amendment.status,
      amendment.status = ''approved'',
      (SELECT r.id FROM funding_program_concept_revisions r
        WHERE r.organization_id = amendment.candidate_owner_organization_id
          AND r.concept_id = amendment.concept_id
          AND r.version = amendment.base_version + 1),
      CASE WHEN amendment.status = ''approved'' THEN amendment.base_version + 1 ELSE NULL END,
      CASE WHEN amendment.status = ''approved'' THEN amendment.revision_snapshot_sha256 ELSE NULL END;
    RETURN;
  END IF;

  SELECT * INTO amendment FROM funding_program_concept_source_amendments
   WHERE id = target_amendment_id AND snapshot_sha256 = target_snapshot_sha256
   FOR UPDATE;
  IF amendment.status <> ''pending'' THEN
    RAISE EXCEPTION ''candidate_source_amendment_not_pending'' USING ERRCODE = ''55000'';
  END IF;
  IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
    RAISE EXCEPTION ''organization_is_not_a_proposed_source_originator'' USING ERRCODE = ''42501'';
  END IF;

  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = amendment.candidate_owner_organization_id
     AND id = amendment.concept_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION ''candidate_source_amendment_candidate_not_found'' USING ERRCODE = ''P0002'';
  END IF;
  IF candidate.version <> amendment.base_version
     OR candidate.lifecycle_state NOT IN (''awaiting_consent'',''approved'')
     OR NOT EXISTS (SELECT 1 FROM funding_program_concept_revisions r
       WHERE r.organization_id = amendment.candidate_owner_organization_id
         AND r.concept_id = amendment.concept_id
         AND r.version = amendment.base_version
         AND r.snapshot_sha256 = amendment.base_snapshot_sha256) THEN
    UPDATE funding_program_concept_source_amendments
       SET status = ''superseded'', updated_at = now()
     WHERE id = amendment.id;
    RETURN QUERY SELECT NULL::uuid, target_action, false, ''superseded''::text,
      false, NULL::uuid, NULL::integer, NULL::text;
    RETURN;
  END IF;

  SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id)
    INTO derived_originator_ids
    FROM unfunded_needs n WHERE n.id = ANY(amendment.proposed_source_need_ids);
  IF derived_originator_ids IS DISTINCT FROM amendment.proposed_source_organization_ids THEN
    UPDATE funding_program_concept_source_amendments
       SET status = ''superseded'', updated_at = now()
     WHERE id = amendment.id;
    RETURN QUERY SELECT NULL::uuid, target_action, false, ''superseded''::text,
      false, NULL::uuid, NULL::integer, NULL::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM unnest(amendment.proposed_source_need_ids) source_need(source_need_id)
      LEFT JOIN unfunded_needs n ON n.id = source_need.source_need_id
     WHERE n.id IS NULL OR n.status <> ''submitted''
        OR NOT EXISTS (SELECT 1 FROM need_evidence e
          WHERE e.organization_id = n.organization_id AND e.need_id = n.id
            AND e.review_status = ''verified'')
        OR (
          n.organization_id <> amendment.candidate_owner_organization_id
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
                   AND amendment.candidate_owner_organization_id = ANY(consent.audience_organization_ids)
                   AND EXISTS (
                     SELECT 1 FROM need_consortium_invitation_current invitation
                      WHERE invitation.source_organization_id = n.organization_id
                        AND invitation.need_id = n.id
                        AND invitation.consent_event_id = consent.consent_event_id
                        AND invitation.recipient_organization_id = amendment.candidate_owner_organization_id
                        AND invitation.action = ''accepted''
                        AND invitation.invitation_expires_at > now()
                   )
                 )
               )
          )
        )
  ) THEN
    UPDATE funding_program_concept_source_amendments
       SET status = ''superseded'', updated_at = now()
     WHERE id = amendment.id;
    RETURN QUERY SELECT NULL::uuid, target_action, false, ''superseded''::text,
      false, NULL::uuid, NULL::integer, NULL::text;
    RETURN;
  END IF;

  SELECT latest.action INTO latest_action
    FROM (
      SELECT e.action FROM funding_program_concept_source_amendment_events e
       WHERE e.amendment_id = amendment.id AND e.organization_id = current_org
       ORDER BY e.created_at DESC, e.id DESC LIMIT 1
    ) latest;
  IF target_action = ''approved'' AND latest_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_source_amendment_already_approved_by_originator'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''rejected'' AND latest_action = ''approved'' THEN
    RAISE EXCEPTION ''candidate_source_amendment_approval_must_be_revoked'' USING ERRCODE = ''55000'';
  END IF;
  IF target_action = ''revoked'' AND latest_action IS DISTINCT FROM ''approved'' THEN
    RAISE EXCEPTION ''candidate_source_amendment_has_no_active_approval'' USING ERRCODE = ''55000'';
  END IF;

  INSERT INTO funding_program_concept_source_amendment_events
    (amendment_id, snapshot_sha256, candidate_owner_organization_id, concept_id,
     organization_id, actor_principal_id, action, idempotency_key,
     request_fingerprint, request_id)
  VALUES
    (amendment.id, amendment.snapshot_sha256, amendment.candidate_owner_organization_id,
     amendment.concept_id, current_org, current_actor, target_action,
     target_idempotency_key, target_request_fingerprint, target_request_id)
  RETURNING * INTO inserted_event;

  IF target_action = ''rejected'' THEN
    UPDATE funding_program_concept_source_amendments
       SET status = ''rejected'', updated_at = now()
     WHERE id = amendment.id;
    RETURN QUERY SELECT inserted_event.id, inserted_event.action, false,
      ''rejected''::text, false, NULL::uuid, NULL::integer, NULL::text;
    RETURN;
  END IF;

  required_count := cardinality(amendment.proposed_source_organization_ids);
  SELECT count(*)::integer INTO approved_count
    FROM (
      SELECT DISTINCT ON (e.organization_id) e.organization_id, e.action
        FROM funding_program_concept_source_amendment_events e
       WHERE e.amendment_id = amendment.id
       ORDER BY e.organization_id, e.created_at DESC, e.id DESC
    ) latest
   WHERE latest.action = ''approved'';

  IF required_count > 0 AND approved_count = required_count THEN
    INSERT INTO funding_program_concept_revisions
      (organization_id, concept_id, version, title, concept_snapshot,
       source_need_ids, source_organization_ids, snapshot_sha256, created_by,
       idempotency_key, request_fingerprint)
    VALUES
      (amendment.candidate_owner_organization_id, amendment.concept_id,
       amendment.base_version + 1, amendment.title_snapshot, amendment.concept_snapshot,
       amendment.proposed_source_need_ids, amendment.proposed_source_organization_ids,
       amendment.revision_snapshot_sha256, current_actor, amendment.id, amendment.snapshot_sha256)
    RETURNING * INTO inserted_revision;

    UPDATE funding_program_concepts
       SET source_need_ids = amendment.proposed_source_need_ids,
           version = amendment.base_version + 1,
           lifecycle_state = ''awaiting_consent'',
           updated_at = now()
     WHERE organization_id = amendment.candidate_owner_organization_id
       AND id = amendment.concept_id;

    DELETE FROM funding_program_concept_originators
     WHERE candidate_owner_organization_id = amendment.candidate_owner_organization_id
       AND concept_id = amendment.concept_id;
    INSERT INTO funding_program_concept_originators
      (candidate_owner_organization_id, concept_id, originator_organization_id)
    SELECT amendment.candidate_owner_organization_id, amendment.concept_id, originator_id
      FROM unnest(amendment.proposed_source_organization_ids) AS proposed_originators(originator_id);

    UPDATE funding_program_concept_source_amendments
       SET status = ''approved'', updated_at = now()
     WHERE id = amendment.id;

    RETURN QUERY SELECT inserted_event.id, inserted_event.action, false,
      ''approved''::text, true, inserted_revision.id, inserted_revision.version,
      inserted_revision.snapshot_sha256;
    RETURN;
  END IF;

  RETURN QUERY SELECT inserted_event.id, inserted_event.action, false,
    ''pending''::text, false, NULL::uuid, NULL::integer, NULL::text;
END;
';

REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_decision(uuid, text, text, uuid, text, uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION record_funding_program_concept_source_amendment_decision(uuid, text, text, uuid, text, uuid)
  OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
