-- Expand the consent projection to cover public and consortium scopes.
ALTER TABLE need_consortium_consent_current RENAME TO need_sharing_consent_current;
ALTER INDEX need_consortium_consent_current_audience_idx RENAME TO need_sharing_consent_current_audience_idx;
ALTER POLICY need_consortium_consent_current_owner_read ON need_sharing_consent_current
  RENAME TO need_sharing_consent_current_owner_read;
ALTER TABLE need_sharing_consent_current
  DROP CONSTRAINT need_consortium_consent_current_sharing_scope_check;
ALTER TABLE need_sharing_consent_current
  ADD CONSTRAINT need_sharing_consent_current_scope_check
  CHECK (sharing_scope IN ('consortium', 'public'));

CREATE OR REPLACE FUNCTION refresh_need_consortium_consent_projection() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''need-sharing-consent:'' || NEW.organization_id::text || '':'' || NEW.need_id::text || '':'' || NEW.sharing_scope, 0
  ));
  IF NEW.sharing_scope IN (''consortium'', ''public'') THEN
    INSERT INTO need_sharing_consent_current
      (source_organization_id, need_id, sharing_scope, consent_event_id,
       action, audience_organization_ids, expires_at, event_created_at, updated_at)
    VALUES
      (NEW.organization_id, NEW.need_id, NEW.sharing_scope, NEW.id,
       NEW.action, NEW.audience_organization_ids, NEW.expires_at, NEW.created_at, now())
    ON CONFLICT (source_organization_id, need_id, sharing_scope)
    DO UPDATE SET
      consent_event_id = EXCLUDED.consent_event_id,
      action = EXCLUDED.action,
      audience_organization_ids = EXCLUDED.audience_organization_ids,
      expires_at = EXCLUDED.expires_at,
      event_created_at = EXCLUDED.event_created_at,
      updated_at = now()
    WHERE EXCLUDED.event_created_at > need_sharing_consent_current.event_created_at
       OR (EXCLUDED.event_created_at = need_sharing_consent_current.event_created_at
           AND EXCLUDED.consent_event_id > need_sharing_consent_current.consent_event_id);
  END IF;
  RETURN NEW;
END;
';

INSERT INTO need_sharing_consent_current
  (source_organization_id, need_id, sharing_scope, consent_event_id,
   action, audience_organization_ids, expires_at, event_created_at, updated_at)
SELECT DISTINCT ON (organization_id, need_id, sharing_scope)
       organization_id, need_id, sharing_scope, id, action,
       audience_organization_ids, expires_at, created_at, now()
  FROM need_sharing_consent_events
 WHERE sharing_scope IN ('consortium', 'public')
 ORDER BY organization_id, need_id, sharing_scope, created_at DESC, id DESC
ON CONFLICT (source_organization_id, need_id, sharing_scope)
DO UPDATE SET
  consent_event_id = EXCLUDED.consent_event_id,
  action = EXCLUDED.action,
  audience_organization_ids = EXCLUDED.audience_organization_ids,
  expires_at = EXCLUDED.expires_at,
  event_created_at = EXCLUDED.event_created_at,
  updated_at = now()
WHERE EXCLUDED.event_created_at > need_sharing_consent_current.event_created_at
   OR (EXCLUDED.event_created_at = need_sharing_consent_current.event_created_at
       AND EXCLUDED.consent_event_id > need_sharing_consent_current.consent_event_id);

CREATE OR REPLACE FUNCTION is_current_consortium_consent(
  source_org uuid, target_need uuid, target_consent uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c
     WHERE c.source_organization_id = source_org
       AND c.need_id = target_need
       AND c.consent_event_id = target_consent
       AND c.action = ''granted''
       AND c.expires_at > now()
       AND nullif(current_setting(''app.organization_id'', true), '''')::uuid = ANY(c.audience_organization_ids)
       AND EXISTS (
         SELECT 1 FROM organization_memberships m
          WHERE m.organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid
            AND m.principal_id = current_setting(''app.principal_id'', true)
            AND m.role IN (''owner'', ''admin'')
       )
  );
';

CREATE OR REPLACE FUNCTION is_current_consortium_consent_for_source(
  source_org uuid, target_need uuid, target_consent uuid, recipient_org uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1 FROM need_sharing_consent_current c
     WHERE c.source_organization_id = source_org
       AND c.need_id = target_need
       AND c.consent_event_id = target_consent
       AND c.action = ''granted''
       AND c.expires_at > now()
       AND recipient_org = ANY(c.audience_organization_ids)
       AND nullif(current_setting(''app.organization_id'', true), '''')::uuid = source_org
       AND EXISTS (
         SELECT 1 FROM organization_memberships m
          WHERE m.organization_id = source_org
            AND m.principal_id = current_setting(''app.principal_id'', true)
            AND m.role IN (''owner'', ''admin'')
       )
  );
';

CREATE OR REPLACE FUNCTION guard_need_consortium_invitation_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_principal text;
  latest_event need_consortium_invitation_events%ROWTYPE;
  active_consent need_sharing_consent_current%ROWTYPE;
BEGIN
  current_org := nullif(current_setting(''app.organization_id'', true), '''')::uuid;
  current_principal := current_setting(''app.principal_id'', true);
  IF current_principal IS NULL OR NEW.actor_principal_id <> current_principal THEN
    RAISE EXCEPTION ''invitation_actor_context_mismatch'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''need-sharing-consent:'' || NEW.source_organization_id::text || '':'' || NEW.need_id::text || '':consortium'', 0
  ));

  IF NEW.action IN (''invited'', ''revoked'') THEN
    IF NEW.source_organization_id <> current_org OR NOT EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org
         AND m.principal_id = current_principal
         AND m.role IN (''owner'', ''admin'')
    ) THEN
      RAISE EXCEPTION ''invitation_source_admin_required'' USING ERRCODE = ''42501'';
    END IF;

    IF NEW.action = ''invited'' THEN
      SELECT c.* INTO active_consent
        FROM need_sharing_consent_current c
       WHERE c.source_organization_id = NEW.source_organization_id
         AND c.need_id = NEW.need_id
         AND c.consent_event_id = NEW.consent_event_id
         AND c.action = ''granted''
         AND c.sharing_scope = ''consortium''
         AND c.expires_at > now()
         AND NEW.recipient_organization_id = ANY(c.audience_organization_ids);
      IF NOT FOUND OR NEW.invitation_expires_at > active_consent.expires_at
         OR NEW.invitation_expires_at > now() + interval ''30 days'' THEN
        RAISE EXCEPTION ''invitation_requires_current_consortium_consent'' USING ERRCODE = ''42501'';
      END IF;
      IF EXISTS (
        SELECT 1 FROM (
          SELECT DISTINCT ON (invitation_id) action, invitation_expires_at
            FROM need_consortium_invitation_events
           WHERE source_organization_id = NEW.source_organization_id
             AND need_id = NEW.need_id
             AND consent_event_id = NEW.consent_event_id
             AND recipient_organization_id = NEW.recipient_organization_id
           ORDER BY invitation_id, created_at DESC, id DESC
        ) current_invitations
        WHERE action IN (''invited'', ''accepted'') AND invitation_expires_at > now()
      ) THEN
        RAISE EXCEPTION ''consortium_invitation_already_active'' USING ERRCODE = ''55000'';
      END IF;
    ELSE
      SELECT e.* INTO latest_event
        FROM need_consortium_invitation_events e
       WHERE e.invitation_id = NEW.invitation_id
       ORDER BY e.created_at DESC, e.id DESC LIMIT 1;
      IF NOT FOUND OR latest_event.action NOT IN (''invited'', ''accepted'')
         OR latest_event.source_organization_id <> NEW.source_organization_id
         OR latest_event.need_id <> NEW.need_id
         OR latest_event.consent_event_id <> NEW.consent_event_id
         OR latest_event.recipient_organization_id <> NEW.recipient_organization_id
         OR latest_event.invitation_expires_at <> NEW.invitation_expires_at THEN
        RAISE EXCEPTION ''invitation_cannot_be_revoked_from_current_state'' USING ERRCODE = ''55000'';
      END IF;
    END IF;
  ELSE
    IF NEW.recipient_organization_id <> current_org OR NOT EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = current_org
         AND m.principal_id = current_principal
         AND m.role IN (''owner'', ''admin'')
    ) THEN
      RAISE EXCEPTION ''invitation_recipient_admin_required'' USING ERRCODE = ''42501'';
    END IF;
    SELECT e.* INTO latest_event
      FROM need_consortium_invitation_events e
     WHERE e.invitation_id = NEW.invitation_id
     ORDER BY e.created_at DESC, e.id DESC LIMIT 1;
    IF NOT FOUND OR latest_event.action <> ''invited''
       OR latest_event.source_organization_id <> NEW.source_organization_id
       OR latest_event.need_id <> NEW.need_id
       OR latest_event.consent_event_id <> NEW.consent_event_id
       OR latest_event.recipient_organization_id <> NEW.recipient_organization_id
       OR latest_event.invitation_expires_at <> NEW.invitation_expires_at
       OR NEW.invitation_expires_at <= now() THEN
      RAISE EXCEPTION ''invitation_not_pending_or_expired'' USING ERRCODE = ''55000'';
    END IF;
    IF NEW.action = ''accepted'' THEN
      SELECT c.* INTO active_consent
        FROM need_sharing_consent_current c
       WHERE c.source_organization_id = NEW.source_organization_id
         AND c.need_id = NEW.need_id
         AND c.consent_event_id = NEW.consent_event_id
         AND c.action = ''granted''
         AND c.sharing_scope = ''consortium''
         AND c.expires_at > now()
         AND NEW.recipient_organization_id = ANY(c.audience_organization_ids);
      IF NOT FOUND THEN
        RAISE EXCEPTION ''invitation_consent_is_no_longer_active'' USING ERRCODE = ''55000'';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
';

CREATE TABLE need_consortium_invitation_current (
  invitation_id uuid PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE REFERENCES need_consortium_invitation_events(id) ON DELETE RESTRICT,
  source_organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  consent_event_id uuid NOT NULL,
  recipient_organization_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('invited', 'accepted', 'declined', 'revoked')),
  invitation_expires_at timestamptz NOT NULL,
  event_created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (source_organization_id, consent_event_id)
    REFERENCES need_sharing_consent_events(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (recipient_organization_id)
    REFERENCES organizations(id) ON DELETE RESTRICT
);
CREATE INDEX need_consortium_invitation_current_access_idx
  ON need_consortium_invitation_current(source_organization_id, need_id, consent_event_id, recipient_organization_id, action, invitation_expires_at);
ALTER TABLE need_consortium_invitation_current ENABLE ROW LEVEL SECURITY;
CREATE POLICY need_consortium_invitation_current_source_read ON need_consortium_invitation_current
  FOR SELECT USING (
    source_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_consortium_invitation_current.source_organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE FUNCTION refresh_need_consortium_invitation_projection() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
BEGIN
  INSERT INTO need_consortium_invitation_current
    (invitation_id, event_id, source_organization_id, need_id, consent_event_id,
     recipient_organization_id, action, invitation_expires_at, event_created_at, updated_at)
  VALUES
    (NEW.invitation_id, NEW.id, NEW.source_organization_id, NEW.need_id, NEW.consent_event_id,
     NEW.recipient_organization_id, NEW.action, NEW.invitation_expires_at, NEW.created_at, now())
  ON CONFLICT (invitation_id) DO UPDATE SET
    event_id = EXCLUDED.event_id,
    action = EXCLUDED.action,
    event_created_at = EXCLUDED.event_created_at,
    updated_at = now()
  WHERE EXCLUDED.event_created_at > need_consortium_invitation_current.event_created_at
     OR (EXCLUDED.event_created_at = need_consortium_invitation_current.event_created_at
         AND EXCLUDED.event_id > need_consortium_invitation_current.event_id);
  RETURN NEW;
END;
';
CREATE TRIGGER need_consortium_invitation_projection_refresh
  AFTER INSERT ON need_consortium_invitation_events
  FOR EACH ROW EXECUTE FUNCTION refresh_need_consortium_invitation_projection();

INSERT INTO need_consortium_invitation_current
  (invitation_id, event_id, source_organization_id, need_id, consent_event_id,
   recipient_organization_id, action, invitation_expires_at, event_created_at, updated_at)
SELECT DISTINCT ON (invitation_id)
       invitation_id, id, source_organization_id, need_id, consent_event_id,
       recipient_organization_id, action, invitation_expires_at, created_at, now()
  FROM need_consortium_invitation_events
 ORDER BY invitation_id, created_at DESC, id DESC;

CREATE FUNCTION can_access_shared_need(source_org uuid, target_need uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1
      FROM need_sharing_consent_current c
     WHERE c.source_organization_id = source_org
       AND c.need_id = target_need
       AND c.action = ''granted''
       AND c.expires_at > now()
       AND source_org <> nullif(current_setting(''app.organization_id'', true), '''')::uuid
       AND EXISTS (
         SELECT 1 FROM organization_memberships m
          WHERE m.organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid
            AND m.principal_id = current_setting(''app.principal_id'', true)
       )
       AND (
         c.sharing_scope = ''public''
         OR (
           c.sharing_scope = ''consortium''
           AND nullif(current_setting(''app.organization_id'', true), '''')::uuid = ANY(c.audience_organization_ids)
           AND EXISTS (
             SELECT 1 FROM need_consortium_invitation_current i
              WHERE i.source_organization_id = c.source_organization_id
                AND i.need_id = c.need_id
                AND i.consent_event_id = c.consent_event_id
                AND i.recipient_organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid
                AND i.action = ''accepted''
                AND i.invitation_expires_at > now()
           )
         )
       )
  );
';
REVOKE ALL ON FUNCTION can_access_shared_need(uuid, uuid) FROM PUBLIC;

CREATE INDEX need_evidence_tenant_need_review_idx
  ON need_evidence(organization_id, need_id, review_status);

CREATE POLICY unfunded_needs_shared_recipient_read ON unfunded_needs
  FOR SELECT USING (
    status = 'submitted'
    AND can_access_shared_need(organization_id, id)
    AND EXISTS (
      SELECT 1 FROM need_evidence e
       WHERE e.organization_id = unfunded_needs.organization_id
         AND e.need_id = unfunded_needs.id
         AND e.review_status = 'verified'
    )
  );

CREATE POLICY need_evidence_shared_recipient_read ON need_evidence
  FOR SELECT USING (
    review_status = 'verified'
    AND can_access_shared_need(organization_id, need_id)
  );
