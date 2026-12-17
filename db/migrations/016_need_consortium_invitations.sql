-- Invitation acceptance is a separate, auditable step after explicit consortium consent.
CREATE TABLE need_consortium_consent_current (
  source_organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  sharing_scope text NOT NULL CHECK (sharing_scope = 'consortium'),
  consent_event_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('granted', 'revoked')),
  audience_organization_ids uuid[] NOT NULL,
  expires_at timestamptz NOT NULL,
  event_created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_organization_id, need_id, sharing_scope),
  FOREIGN KEY (source_organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (source_organization_id, consent_event_id)
    REFERENCES need_sharing_consent_events(organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX need_consortium_consent_current_audience_idx
  ON need_consortium_consent_current USING gin(audience_organization_ids);

ALTER TABLE need_consortium_consent_current ENABLE ROW LEVEL SECURITY;
CREATE POLICY need_consortium_consent_current_owner_read ON need_consortium_consent_current
  FOR SELECT USING (
    source_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_consortium_consent_current.source_organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE FUNCTION refresh_need_consortium_consent_projection() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    ''need-sharing-consent:'' || NEW.organization_id::text || '':'' || NEW.need_id::text || '':'' || NEW.sharing_scope, 0
  ));
  IF NEW.sharing_scope = ''consortium'' THEN
    INSERT INTO need_consortium_consent_current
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
    WHERE EXCLUDED.event_created_at > need_consortium_consent_current.event_created_at
       OR (EXCLUDED.event_created_at = need_consortium_consent_current.event_created_at
           AND EXCLUDED.consent_event_id > need_consortium_consent_current.consent_event_id);
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER need_sharing_consent_projection_refresh
  AFTER INSERT ON need_sharing_consent_events
  FOR EACH ROW EXECUTE FUNCTION refresh_need_consortium_consent_projection();

INSERT INTO need_consortium_consent_current
  (source_organization_id, need_id, sharing_scope, consent_event_id,
   action, audience_organization_ids, expires_at, event_created_at, updated_at)
SELECT DISTINCT ON (organization_id, need_id, sharing_scope)
       organization_id, need_id, sharing_scope, id, action,
       audience_organization_ids, expires_at, created_at, now()
  FROM need_sharing_consent_events
 WHERE sharing_scope = 'consortium'
 ORDER BY organization_id, need_id, sharing_scope, created_at DESC, id DESC;

CREATE FUNCTION is_current_consortium_consent(
  source_org uuid, target_need uuid, target_consent uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1 FROM need_consortium_consent_current c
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
REVOKE ALL ON FUNCTION is_current_consortium_consent(uuid, uuid, uuid) FROM PUBLIC;

CREATE FUNCTION is_current_consortium_consent_for_source(
  source_org uuid, target_need uuid, target_consent uuid, recipient_org uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1 FROM need_consortium_consent_current c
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
REVOKE ALL ON FUNCTION is_current_consortium_consent_for_source(uuid, uuid, uuid, uuid) FROM PUBLIC;

CREATE TABLE need_consortium_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL,
  source_organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  consent_event_id uuid NOT NULL,
  recipient_organization_id uuid NOT NULL,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('invited', 'accepted', 'declined', 'revoked')),
  invitation_expires_at timestamptz NOT NULL,
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (source_organization_id, consent_event_id)
    REFERENCES need_sharing_consent_events(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (recipient_organization_id)
    REFERENCES organizations(id) ON DELETE RESTRICT,
  CHECK (source_organization_id <> recipient_organization_id),
  CHECK (action = 'revoked' OR invitation_expires_at > created_at)
);

CREATE INDEX need_consortium_invitation_source_idx
  ON need_consortium_invitation_events(source_organization_id, need_id, created_at DESC, id DESC);
CREATE INDEX need_consortium_invitation_recipient_idx
  ON need_consortium_invitation_events(recipient_organization_id, created_at DESC, id DESC);
CREATE INDEX need_consortium_invitation_state_idx
  ON need_consortium_invitation_events(invitation_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX need_consortium_invitation_single_invite_idx
  ON need_consortium_invitation_events(invitation_id) WHERE action = 'invited';
CREATE FUNCTION guard_need_consortium_invitation_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  current_org uuid;
  current_principal text;
  latest_event need_consortium_invitation_events%ROWTYPE;
  active_consent need_consortium_consent_current%ROWTYPE;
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
        FROM need_consortium_consent_current c
       WHERE c.source_organization_id = NEW.source_organization_id
         AND c.need_id = NEW.need_id
         AND c.consent_event_id = NEW.consent_event_id
         AND c.action = ''granted''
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
        FROM need_consortium_consent_current c
       WHERE c.source_organization_id = NEW.source_organization_id
         AND c.need_id = NEW.need_id
         AND c.consent_event_id = NEW.consent_event_id
         AND c.action = ''granted''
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
CREATE TRIGGER need_consortium_invitation_insert_guard
  BEFORE INSERT ON need_consortium_invitation_events
  FOR EACH ROW EXECUTE FUNCTION guard_need_consortium_invitation_insert();


CREATE FUNCTION reject_need_consortium_invitation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''need_consortium_invitation_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER need_consortium_invitation_events_immutable
  BEFORE UPDATE OR DELETE ON need_consortium_invitation_events
  FOR EACH ROW EXECUTE FUNCTION reject_need_consortium_invitation_mutation();

ALTER TABLE need_consortium_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_consortium_invitation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY need_consortium_invitation_owner_read ON need_consortium_invitation_events
  FOR SELECT USING (
    (source_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND EXISTS (
        SELECT 1 FROM organization_memberships m
         WHERE m.organization_id = need_consortium_invitation_events.source_organization_id
           AND m.principal_id = current_setting('app.principal_id', true)
           AND m.role IN ('owner', 'admin')
      ))
    OR
    (recipient_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND EXISTS (
        SELECT 1 FROM organization_memberships m
         WHERE m.organization_id = need_consortium_invitation_events.recipient_organization_id
           AND m.principal_id = current_setting('app.principal_id', true)
           AND m.role IN ('owner', 'admin')
      ))
  );

CREATE POLICY need_consortium_invitation_source_insert ON need_consortium_invitation_events
  FOR INSERT WITH CHECK (
    source_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND action IN ('invited', 'revoked')
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_consortium_invitation_events.source_organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE POLICY need_consortium_invitation_recipient_insert ON need_consortium_invitation_events
  FOR INSERT WITH CHECK (
    recipient_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND action IN ('accepted', 'declined')
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_consortium_invitation_events.recipient_organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );
