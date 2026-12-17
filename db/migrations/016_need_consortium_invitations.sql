-- Invitation acceptance is a separate, auditable step after explicit consortium consent.
CREATE FUNCTION is_current_consortium_consent(
  source_org uuid, target_need uuid, target_consent uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1
      FROM need_sharing_consent_events c
     WHERE c.organization_id = source_org
       AND c.need_id = target_need
       AND c.id = target_consent
       AND c.action = ''granted''
       AND c.sharing_scope = ''consortium''
       AND c.expires_at > now()
       AND nullif(current_setting(''app.organization_id'', true), '''')::uuid = ANY(c.audience_organization_ids)
       AND EXISTS (
         SELECT 1 FROM organization_memberships m
          WHERE m.organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid
            AND m.principal_id = current_setting(''app.principal_id'', true)
            AND m.role IN (''owner'', ''admin'')
       )
       AND NOT EXISTS (
         SELECT 1
           FROM need_sharing_consent_events later
          WHERE later.organization_id = c.organization_id
            AND later.need_id = c.need_id
            AND later.sharing_scope = c.sharing_scope
            AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
       )
  );
';
REVOKE ALL ON FUNCTION is_current_consortium_consent(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_current_consortium_consent(uuid, uuid, uuid) TO opengrant_runtime;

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
