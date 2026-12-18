-- Tenant-private delivery capacity declarations. A declaration is time-bounded and never
-- treated as public availability, a reservation, or an engagement commitment.
CREATE TABLE partner_capacity_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  declaration_id uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('declared', 'withdrawn')),
  capability text NOT NULL CHECK (length(trim(capability)) BETWEEN 2 AND 100),
  sector text NOT NULL CHECK (length(trim(sector)) BETWEEN 2 AND 80),
  geography text NOT NULL CHECK (geography = 'GLOBAL' OR geography ~ '^[A-Z]{2}$'),
  capacity_quantity numeric(14,2) NOT NULL CHECK (capacity_quantity > 0 AND capacity_quantity <= 1000000000),
  capacity_unit text NOT NULL CHECK (length(trim(capacity_unit)) BETWEEN 1 AND 40),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  share_with_network boolean NOT NULL DEFAULT false,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  withdrawal_reason text CHECK (withdrawal_reason IS NULL OR length(trim(withdrawal_reason)) BETWEEN 3 AND 500),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (window_end > window_start),
  CHECK (window_end <= window_start + interval '366 days'),
  CHECK ((action = 'declared' AND withdrawal_reason IS NULL)
      OR (action = 'withdrawn' AND withdrawal_reason IS NOT NULL))
);

CREATE UNIQUE INDEX partner_capacity_one_declaration_idx
  ON partner_capacity_events(declaration_id) WHERE action = 'declared';
CREATE UNIQUE INDEX partner_capacity_single_withdrawal_idx
  ON partner_capacity_events(declaration_id) WHERE action = 'withdrawn';
CREATE INDEX partner_capacity_tenant_window_idx
  ON partner_capacity_events(organization_id, window_start, window_end, created_at DESC);
CREATE INDEX partner_capacity_declaration_history_idx
  ON partner_capacity_events(declaration_id, created_at DESC, id DESC);

CREATE FUNCTION guard_partner_capacity_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  original partner_capacity_events%ROWTYPE;
  latest partner_capacity_events%ROWTYPE;
BEGIN
  IF NEW.organization_id <> nullif(current_setting(''app.organization_id'', true), '''')::uuid
     OR NEW.actor_principal_id <> current_setting(''app.principal_id'', true)
     OR NOT EXISTS (
       SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = NEW.organization_id
          AND m.principal_id = NEW.actor_principal_id
          AND m.role IN (''owner'', ''admin'')
     ) THEN
    RAISE EXCEPTION ''partner_capacity_admin_required'' USING ERRCODE = ''42501'';
  END IF;
  IF NEW.action = ''declared'' THEN
    IF NEW.window_start < now() - interval ''1 day'' OR NEW.window_end <= now() THEN
      RAISE EXCEPTION ''partner_capacity_window_invalid'' USING ERRCODE = ''22023'';
    END IF;
    IF NEW.share_with_network AND NOT EXISTS (
      SELECT 1 FROM partner_profiles p
       WHERE p.organization_id = NEW.organization_id
         AND p.network_visibility = ''discoverable''
         AND p.verification_status = ''verified''
         AND NEW.capability = ANY(p.capabilities)
         AND NEW.sector = ANY(p.sectors)
         AND (NEW.geography = ANY(p.geographies) OR ''GLOBAL'' = ANY(p.geographies))
    ) THEN
      RAISE EXCEPTION ''partner_capacity_network_sharing_requires_verified_profile'' USING ERRCODE = ''42501'';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO original FROM partner_capacity_events
   WHERE declaration_id = NEW.declaration_id AND action = ''declared'';
  IF NOT FOUND OR original.organization_id <> NEW.organization_id
     OR original.capability <> NEW.capability OR original.sector <> NEW.sector
     OR original.geography <> NEW.geography
     OR original.capacity_quantity <> NEW.capacity_quantity
     OR original.capacity_unit <> NEW.capacity_unit
     OR original.window_start <> NEW.window_start OR original.window_end <> NEW.window_end
     OR original.share_with_network <> NEW.share_with_network THEN
    RAISE EXCEPTION ''partner_capacity_declaration_mismatch'' USING ERRCODE = ''55000'';
  END IF;
  SELECT * INTO latest FROM partner_capacity_events
   WHERE declaration_id = NEW.declaration_id
   ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF latest.action <> ''declared'' THEN
    RAISE EXCEPTION ''partner_capacity_already_withdrawn'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER partner_capacity_event_guard
  BEFORE INSERT ON partner_capacity_events
  FOR EACH ROW EXECUTE FUNCTION guard_partner_capacity_event();

CREATE FUNCTION reject_partner_capacity_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''partner_capacity_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER partner_capacity_events_immutable
  BEFORE UPDATE OR DELETE ON partner_capacity_events
  FOR EACH ROW EXECUTE FUNCTION reject_partner_capacity_mutation();

ALTER TABLE partner_capacity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_capacity_events FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_capacity_tenant_read ON partner_capacity_events
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_capacity_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );
CREATE POLICY partner_capacity_tenant_insert ON partner_capacity_events
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_capacity_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );
