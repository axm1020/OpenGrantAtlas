-- Governed source-set amendments: immutable proposals, snapshot-bound events,
-- and atomic revision replacement after unanimous originator approval.
CREATE TABLE funding_program_concept_source_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  base_version integer NOT NULL CHECK (base_version > 0),
  base_snapshot_sha256 text NOT NULL CHECK (base_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  proposed_source_need_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_need_ids) BETWEEN 2 AND 30),
  proposed_source_organization_ids uuid[] NOT NULL CHECK (cardinality(proposed_source_organization_ids) BETWEEN 1 AND 30),
  amendment_snapshot_sha256 text NOT NULL CHECK (amendment_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  replacement_revision_sha256 text NOT NULL CHECK (replacement_revision_sha256 ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 20 AND 2000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  FOREIGN KEY (candidate_owner_organization_id, concept_id)
    REFERENCES funding_program_concepts(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, idempotency_key),
  UNIQUE (candidate_owner_organization_id, concept_id, id, amendment_snapshot_sha256)
);
CREATE INDEX funding_program_concept_source_amendments_latest_idx
 ON funding_program_concept_source_amendments(candidate_owner_organization_id, concept_id, created_at DESC, id DESC);

CREATE TABLE funding_program_concept_source_amendment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  amendment_id uuid NOT NULL,
  amendment_snapshot_sha256 text NOT NULL CHECK (amendment_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('approved','rejected','revoked')),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_owner_organization_id, concept_id, amendment_id, amendment_snapshot_sha256)
    REFERENCES funding_program_concept_source_amendments
      (candidate_owner_organization_id, concept_id, id, amendment_snapshot_sha256) ON DELETE RESTRICT
);
CREATE INDEX funding_program_concept_source_amendment_events_latest_idx
 ON funding_program_concept_source_amendment_events(amendment_id, organization_id, created_at DESC, id DESC);

ALTER TABLE funding_program_concept_source_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendments FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concept_source_amendment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY funding_program_source_amendments_owner_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
  candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m
   WHERE m.organization_id = candidate_owner_organization_id
    AND m.principal_id = current_setting('app.principal_id', true))
 );
CREATE POLICY funding_program_source_amendments_originator_read
 ON funding_program_concept_source_amendments FOR SELECT USING (
  proposed_source_organization_ids @> ARRAY[nullif(current_setting('app.organization_id', true), '')::uuid]
 );
CREATE POLICY funding_program_source_amendment_events_party_read
 ON funding_program_concept_source_amendment_events FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  OR candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
 );
CREATE POLICY funding_program_source_amendment_events_originator_insert
 ON funding_program_concept_source_amendment_events FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND actor_principal_id = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m
   WHERE m.organization_id = organization_id
    AND m.principal_id = current_setting('app.principal_id', true)
    AND m.role IN ('owner','admin'))
 );

CREATE FUNCTION guard_funding_program_source_amendment_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'funding_program_source_amendment_is_immutable' USING ERRCODE = '55000';
 END IF;
 IF NEW.candidate_owner_organization_id IS DISTINCT FROM OLD.candidate_owner_organization_id
  OR NEW.concept_id IS DISTINCT FROM OLD.concept_id
  OR NEW.base_version IS DISTINCT FROM OLD.base_version
  OR NEW.base_snapshot_sha256 IS DISTINCT FROM OLD.base_snapshot_sha256
  OR NEW.proposed_source_need_ids IS DISTINCT FROM OLD.proposed_source_need_ids
  OR NEW.proposed_source_organization_ids IS DISTINCT FROM OLD.proposed_source_organization_ids
  OR NEW.amendment_snapshot_sha256 IS DISTINCT FROM OLD.amendment_snapshot_sha256
  OR NEW.replacement_revision_sha256 IS DISTINCT FROM OLD.replacement_revision_sha256
  OR NEW.reason IS DISTINCT FROM OLD.reason
  OR NEW.created_by IS DISTINCT FROM OLD.created_by
  OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
  OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
  OR OLD.status <> 'pending'
  OR NEW.status NOT IN ('approved','rejected','superseded') THEN
  RAISE EXCEPTION 'funding_program_source_amendment_snapshot_is_immutable' USING ERRCODE = '55000';
 END IF;
 RETURN NEW;
END;
$function$;
CREATE TRIGGER funding_program_source_amendment_snapshot_guard
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendments
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_snapshot();

CREATE FUNCTION guard_funding_program_source_amendment_event_immutable() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
 RAISE EXCEPTION 'funding_program_source_amendment_event_is_immutable' USING ERRCODE = '55000';
END;
$function$;
CREATE TRIGGER funding_program_source_amendment_event_immutable
 BEFORE UPDATE OR DELETE ON funding_program_concept_source_amendment_events
 FOR EACH ROW EXECUTE FUNCTION guard_funding_program_source_amendment_event_immutable();

GRANT SELECT, INSERT, UPDATE ON funding_program_concept_source_amendments TO opengrant_concept_governor;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_concept_governor;
GRANT SELECT ON funding_program_concept_revisions, funding_program_concept_originators,
 funding_program_concepts, organization_memberships, unfunded_needs, need_evidence,
 need_sharing_consent_current, need_consortium_invitation_current TO opengrant_concept_governor;
GRANT INSERT ON funding_program_concept_revisions, funding_program_concept_originators TO opengrant_concept_governor;
GRANT DELETE ON funding_program_concept_originators TO opengrant_concept_governor;
GRANT UPDATE (source_need_ids, version, lifecycle_state, updated_at) ON funding_program_concepts TO opengrant_concept_governor;

CREATE FUNCTION create_funding_program_concept_source_amendment(
 target_owner_organization_id uuid, target_concept_id uuid, expected_version integer,
 target_base_snapshot_sha256 text, proposed_need_ids uuid[], proposed_originator_ids uuid[],
 target_amendment_snapshot_sha256 text, target_revision_snapshot_sha256 text,
 target_reason text, target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(amendment_id uuid, amendment_snapshot_sha256 text, status text, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 candidate funding_program_concepts%ROWTYPE;
 current_revision funding_program_concept_revisions%ROWTYPE;
 prior funding_program_concept_source_amendments%ROWTYPE;
 derived_orgs uuid[];
 inserted funding_program_concept_source_amendments%ROWTYPE;
BEGIN
 IF current_org IS DISTINCT FROM target_owner_organization_id OR current_actor IS NULL
  OR NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin','editor')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_editor_required' USING ERRCODE='42501';
 END IF;
 IF expected_version IS NULL OR expected_version < 1
  OR target_base_snapshot_sha256 IS NULL OR target_base_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ '^[a-f0-9]{64}
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,amendment.created_by);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_amendment_snapshot_sha256 IS NULL OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_revision_snapshot_sha256 IS NULL OR target_revision_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_idempotency_key IS NULL OR target_reason IS NULL OR length(trim(target_reason)) NOT BETWEEN 20 AND 2000
  OR proposed_need_ids IS NULL OR cardinality(proposed_need_ids) NOT BETWEEN 2 AND 30
  OR proposed_originator_ids IS NULL OR cardinality(proposed_originator_ids) NOT BETWEEN 1 AND 30
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_amendment_snapshot_sha256 IS NULL OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_amendment_snapshot_sha256 IS NULL OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_revision_snapshot_sha256 IS NULL OR target_revision_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_idempotency_key IS NULL OR target_reason IS NULL OR length(trim(target_reason)) NOT BETWEEN 20 AND 2000
  OR proposed_need_ids IS NULL OR cardinality(proposed_need_ids) NOT BETWEEN 2 AND 30
  OR proposed_originator_ids IS NULL OR cardinality(proposed_originator_ids) NOT BETWEEN 1 AND 30
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;
 THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_amendment_snapshot_sha256 IS NULL OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_revision_snapshot_sha256 IS NULL OR target_revision_snapshot_sha256 !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_request_fingerprint IS NULL OR target_request_fingerprint !~ '^[a-f0-9]{64}
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;

  OR target_idempotency_key IS NULL OR target_reason IS NULL OR length(trim(target_reason)) NOT BETWEEN 20 AND 2000
  OR proposed_need_ids IS NULL OR cardinality(proposed_need_ids) NOT BETWEEN 2 AND 30
  OR proposed_originator_ids IS NULL OR cardinality(proposed_originator_ids) NOT BETWEEN 1 AND 30
  OR (SELECT count(DISTINCT x) FROM unnest(proposed_need_ids) x) <> cardinality(proposed_need_ids) THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO prior FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id AND idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.request_fingerprint <> target_request_fingerprint OR prior.concept_id <> target_concept_id THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id, prior.amendment_snapshot_sha256, prior.status, true;
  RETURN;
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND OR candidate.version <> expected_version THEN
  RAISE EXCEPTION 'candidate_source_amendment_stale_base_version' USING ERRCODE='40001';
 END IF;
 SELECT * INTO current_revision FROM funding_program_concept_revisions
  WHERE organization_id=target_owner_organization_id AND concept_id=target_concept_id AND version=expected_version;
 IF NOT FOUND OR current_revision.snapshot_sha256 <> target_base_snapshot_sha256
  OR current_revision.source_need_ids IS DISTINCT FROM candidate.source_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_base_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 IF candidate.lifecycle_state NOT IN ('awaiting_consent','approved') THEN
  RAISE EXCEPTION 'candidate_source_amendment_lifecycle_not_editable' USING ERRCODE='55000';
 END IF;
 SELECT array_agg(DISTINCT n.organization_id ORDER BY n.organization_id) INTO derived_orgs
  FROM unfunded_needs n WHERE n.id = ANY(proposed_need_ids);
 IF cardinality(derived_orgs) IS DISTINCT FROM cardinality(proposed_originator_ids)
  OR derived_orgs IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(proposed_originator_ids) x) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originators_must_be_derived' USING ERRCODE='22023';
 END IF;
 IF proposed_need_ids @> current_revision.source_need_ids AND current_revision.source_need_ids @> proposed_need_ids THEN
  RAISE EXCEPTION 'candidate_source_amendment_noop' USING ERRCODE='22023';
 END IF;
 IF EXISTS (
  SELECT 1 FROM unnest(proposed_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status <> 'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id
    AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id <> target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i
       WHERE i.source_organization_id=n.organization_id AND i.need_id=n.id
        AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id
        AND i.action='accepted' AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendments
  (candidate_owner_organization_id,concept_id,base_version,base_snapshot_sha256,
   proposed_source_need_ids,proposed_source_organization_ids,amendment_snapshot_sha256,
   replacement_revision_sha256,reason,created_by,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,expected_version,target_base_snapshot_sha256,
   proposed_need_ids,derived_orgs,target_amendment_snapshot_sha256,target_revision_snapshot_sha256,
   trim(target_reason),current_actor,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 RETURN QUERY SELECT inserted.id,inserted.amendment_snapshot_sha256,inserted.status,false;
END;
$function$;

CREATE FUNCTION record_funding_program_concept_source_amendment_event(
 target_owner_organization_id uuid, target_concept_id uuid, target_amendment_id uuid,
 target_amendment_snapshot_sha256 text, target_action text,
 target_idempotency_key uuid, target_request_fingerprint text, target_request_id uuid
) RETURNS TABLE(event_id uuid, amendment_status text, replayed boolean, revision_version integer, revision_snapshot_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $function$
DECLARE
 current_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
 current_actor text := current_setting('app.principal_id', true);
 amendment funding_program_concept_source_amendments%ROWTYPE;
 candidate funding_program_concepts%ROWTYPE;
 prior funding_program_concept_source_amendment_events%ROWTYPE;
 inserted funding_program_concept_source_amendment_events%ROWTYPE;
 latest_action text;
 total_approvers integer;
 approved_approvers integer;
 rejected_approvers integer;
 new_version integer;
 current_title text;
 current_concept jsonb;
BEGIN
 IF current_org IS NULL OR current_actor IS NULL OR NOT EXISTS (
  SELECT 1 FROM organization_memberships m WHERE m.organization_id=current_org
   AND m.principal_id=current_actor AND m.role IN ('owner','admin')) THEN
  RAISE EXCEPTION 'candidate_source_amendment_originator_admin_required' USING ERRCODE='42501';
 END IF;
 IF target_action NOT IN ('approved','rejected','revoked') OR target_idempotency_key IS NULL
  OR target_request_fingerprint !~ '^[a-f0-9]{64}$'
  OR target_amendment_snapshot_sha256 !~ '^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid_candidate_source_amendment_event' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('funding-program-concept:'||target_owner_organization_id::text||':'||target_concept_id::text,0));
 SELECT * INTO amendment FROM funding_program_concept_source_amendments
  WHERE candidate_owner_organization_id=target_owner_organization_id
   AND concept_id=target_concept_id AND id=target_amendment_id FOR UPDATE;
 IF NOT FOUND OR amendment.amendment_snapshot_sha256 <> target_amendment_snapshot_sha256 THEN
  RAISE EXCEPTION 'candidate_source_amendment_snapshot_mismatch' USING ERRCODE='55000';
 END IF;
 SELECT * INTO candidate FROM funding_program_concepts
  WHERE organization_id=target_owner_organization_id AND id=target_concept_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'candidate_source_amendment_candidate_not_found' USING ERRCODE='P0002'; END IF;
 IF candidate.version <> amendment.base_version OR NOT EXISTS (
  SELECT 1 FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
   AND r.concept_id=target_concept_id AND r.version=amendment.base_version
   AND r.snapshot_sha256=amendment.base_snapshot_sha256) THEN
  IF amendment.status='pending' THEN
   UPDATE funding_program_concept_source_amendments SET status='superseded',resolved_at=now() WHERE id=amendment.id;
  END IF;
  RETURN QUERY SELECT NULL::uuid,'superseded'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF amendment.status <> 'pending' THEN
  RAISE EXCEPTION 'candidate_source_amendment_not_pending' USING ERRCODE='55000';
 END IF;
 IF NOT (current_org = ANY(amendment.proposed_source_organization_ids)) THEN
  RAISE EXCEPTION 'organization_is_not_a_proposed_source_originator' USING ERRCODE='42501';
 END IF;
 SELECT * INTO prior FROM funding_program_concept_source_amendment_events WHERE idempotency_key=target_idempotency_key;
 IF FOUND THEN
  IF prior.organization_id<>current_org OR prior.request_fingerprint<>target_request_fingerprint
   OR prior.action<>target_action OR prior.amendment_snapshot_sha256<>target_amendment_snapshot_sha256 THEN
   RAISE EXCEPTION 'candidate_source_amendment_idempotency_key_reused' USING ERRCODE='23505';
  END IF;
  RETURN QUERY SELECT prior.id,amendment.status,true,NULL::integer,NULL::text;
  RETURN;
 END IF;
 SELECT action INTO latest_action FROM funding_program_concept_source_amendment_events
  WHERE amendment_id=target_amendment_id AND organization_id=current_org
  ORDER BY created_at DESC,id DESC LIMIT 1;
 IF target_action='approved' AND latest_action='approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_approved' USING ERRCODE='55000';
 END IF;
 IF target_action='revoked' AND latest_action IS DISTINCT FROM 'approved' THEN
  RAISE EXCEPTION 'candidate_source_amendment_approval_not_active' USING ERRCODE='55000';
 END IF;
 IF target_action='rejected' AND latest_action='rejected' THEN
  RAISE EXCEPTION 'candidate_source_amendment_already_rejected' USING ERRCODE='55000';
 END IF;
 IF target_action IN ('approved','rejected') AND EXISTS (
  SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
  WHERE n.id IS NULL OR n.status<>'submitted'
   OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
   OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
     AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
     AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
      AND target_owner_organization_id=ANY(c.audience_organization_ids)
      AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
       AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
       AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
       AND i.invitation_expires_at>now()))))
 ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
 INSERT INTO funding_program_concept_source_amendment_events
  (candidate_owner_organization_id,concept_id,amendment_id,amendment_snapshot_sha256,
   organization_id,actor_principal_id,action,idempotency_key,request_fingerprint,request_id)
 VALUES (target_owner_organization_id,target_concept_id,target_amendment_id,target_amendment_snapshot_sha256,
   current_org,current_actor,target_action,target_idempotency_key,target_request_fingerprint,target_request_id)
 RETURNING * INTO inserted;
 SELECT count(*) INTO total_approvers FROM unnest(amendment.proposed_source_organization_ids);
 SELECT count(*) INTO approved_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='approved';
 SELECT count(*) INTO rejected_approvers FROM (
  SELECT DISTINCT ON (organization_id) organization_id,action
   FROM funding_program_concept_source_amendment_events
   WHERE amendment_id=target_amendment_id ORDER BY organization_id,created_at DESC,id DESC
 ) latest WHERE action='rejected';
 IF rejected_approvers>0 THEN
  UPDATE funding_program_concept_source_amendments SET status='rejected',resolved_at=now() WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'rejected'::text,false,NULL::integer,NULL::text;
  RETURN;
 END IF;
 IF approved_approvers=total_approvers THEN
  -- Revalidate immediately before the atomic replacement.
  IF EXISTS (
   SELECT 1 FROM unnest(amendment.proposed_source_need_ids) x LEFT JOIN unfunded_needs n ON n.id=x
   WHERE n.id IS NULL OR n.status<>'submitted'
    OR NOT EXISTS (SELECT 1 FROM need_evidence e WHERE e.organization_id=n.organization_id AND e.need_id=n.id AND e.review_status='verified')
    OR (n.organization_id<>target_owner_organization_id AND NOT EXISTS (
     SELECT 1 FROM need_sharing_consent_current c WHERE c.source_organization_id=n.organization_id
      AND c.need_id=n.id AND c.action='granted' AND c.expires_at>now()
      AND (c.sharing_scope='public' OR (c.sharing_scope='consortium'
       AND target_owner_organization_id=ANY(c.audience_organization_ids)
       AND EXISTS (SELECT 1 FROM need_consortium_invitation_current i WHERE i.source_organization_id=n.organization_id
        AND i.need_id=n.id AND i.consent_event_id=c.consent_event_id
        AND i.recipient_organization_id=target_owner_organization_id AND i.action='accepted'
        AND i.invitation_expires_at>now()))))
  ) THEN RAISE EXCEPTION 'candidate_source_amendment_source_access_invalid' USING ERRCODE='55000'; END IF;
  SELECT r.title,r.concept_snapshot INTO current_title,current_concept
   FROM funding_program_concept_revisions r WHERE r.organization_id=target_owner_organization_id
    AND r.concept_id=target_concept_id AND r.version=amendment.base_version;
  new_version:=amendment.base_version+1;
  INSERT INTO funding_program_concept_revisions
   (organization_id,concept_id,version,title,concept_snapshot,source_need_ids,
    source_organization_ids,snapshot_sha256,created_by)
  VALUES (target_owner_organization_id,target_concept_id,new_version,current_title,current_concept,
   amendment.proposed_source_need_ids,amendment.proposed_source_organization_ids,
   amendment.replacement_revision_sha256,current_actor);
  UPDATE funding_program_concepts SET source_need_ids=amendment.proposed_source_need_ids,
   version=new_version,lifecycle_state='awaiting_consent',updated_at=now()
   WHERE organization_id=target_owner_organization_id AND id=target_concept_id;
  DELETE FROM funding_program_concept_originators
   WHERE candidate_owner_organization_id=target_owner_organization_id AND concept_id=target_concept_id;
  INSERT INTO funding_program_concept_originators(candidate_owner_organization_id,concept_id,originator_organization_id)
   SELECT target_owner_organization_id,target_concept_id,x
    FROM unnest(amendment.proposed_source_organization_ids) x;
  UPDATE funding_program_concept_source_amendments SET status='approved',resolved_at=now()
   WHERE id=target_amendment_id;
  RETURN QUERY SELECT inserted.id,'approved'::text,false,new_version,amendment.replacement_revision_sha256;
  RETURN;
 END IF;
 RETURN QUERY SELECT inserted.id,'pending'::text,false,NULL::integer,NULL::text;
END;
$function$;

REVOKE ALL ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) FROM PUBLIC;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
ALTER FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) OWNER TO opengrant_concept_governor;
REVOKE opengrant_concept_governor FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid,uuid,integer,text,uuid[],uuid[],text,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_event(uuid,uuid,uuid,text,text,uuid,text,uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendments TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_source_amendment_events TO opengrant_runtime;
