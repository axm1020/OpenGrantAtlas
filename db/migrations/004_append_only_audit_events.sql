-- Append-only, per-organization hash-chained audit history.
CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  sequence_no bigint NOT NULL CHECK (sequence_no > 0),
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (length(trim(action)) BETWEEN 1 AND 100),
  resource_type text NOT NULL CHECK (length(trim(resource_type)) BETWEEN 1 AND 80),
  resource_id text NOT NULL CHECK (length(trim(resource_id)) BETWEEN 1 AND 255),
  request_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  previous_hash text CHECK (previous_hash IS NULL OR previous_hash ~ '^[a-f0-9]{64}$'),
  event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, sequence_no),
  UNIQUE (organization_id, event_hash)
);

CREATE INDEX audit_events_tenant_timeline_idx
  ON audit_events(organization_id, sequence_no DESC);

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

CREATE POLICY audit_member_read ON audit_events
  FOR SELECT
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = audit_events.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY audit_editor_insert ON audit_events
  FOR INSERT
  WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = audit_events.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  );

CREATE FUNCTION reject_audit_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events_are_append_only';
END;
$$;

CREATE TRIGGER audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION reject_audit_event_mutation();
