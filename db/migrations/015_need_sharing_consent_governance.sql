-- Sharing is a separate, revocable governance decision, never an attribute
-- that a submitter can set while creating a need.
UPDATE unfunded_needs SET sharing_scope = 'private' WHERE sharing_scope <> 'private';
ALTER TABLE unfunded_needs ADD CONSTRAINT unfunded_needs_private_until_consent CHECK (sharing_scope = 'private');

CREATE FUNCTION uuid_array_has_duplicates(input_ids uuid[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS '
  SELECT cardinality(input_ids) <> (SELECT count(DISTINCT element)::integer FROM unnest(input_ids) AS elements(element))
';

CREATE TABLE need_sharing_consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('granted', 'revoked')),
  sharing_scope text NOT NULL CHECK (sharing_scope IN ('consortium', 'public')),
  purpose text NOT NULL CHECK (length(trim(purpose)) BETWEEN 20 AND 1000),
  audience_organization_ids uuid[] NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL,
  idempotency_key uuid NOT NULL,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, idempotency_key),
  CHECK (action = 'revoked' OR expires_at > created_at),
  CHECK (cardinality(audience_organization_ids) <= 50),
  CHECK (array_position(audience_organization_ids, NULL) IS NULL),
  CHECK (
    (sharing_scope = 'public' AND cardinality(audience_organization_ids) = 0)
    OR
    (sharing_scope = 'consortium' AND cardinality(audience_organization_ids) BETWEEN 1 AND 50)
  ),
  CHECK (NOT uuid_array_has_duplicates(audience_organization_ids))
);

CREATE INDEX need_sharing_consent_history_idx
  ON need_sharing_consent_events(organization_id, need_id, sharing_scope, created_at DESC, id DESC);
CREATE INDEX need_sharing_consent_expiry_idx
  ON need_sharing_consent_events(organization_id, expires_at DESC)
  WHERE action = 'granted';

CREATE FUNCTION reject_need_sharing_consent_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''need_sharing_consent_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER need_sharing_consent_events_immutable
  BEFORE UPDATE OR DELETE ON need_sharing_consent_events
  FOR EACH ROW EXECUTE FUNCTION reject_need_sharing_consent_mutation();

ALTER TABLE need_sharing_consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_sharing_consent_events FORCE ROW LEVEL SECURITY;

CREATE POLICY need_sharing_consent_member_read ON need_sharing_consent_events
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_sharing_consent_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE POLICY need_sharing_consent_admin_insert ON need_sharing_consent_events
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = need_sharing_consent_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );
