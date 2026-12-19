-- Capacity reservations are a separate, consent-bound ledger. Declarations remain
-- supply signals; only bilateral confirmation creates a committed reservation.
CREATE TABLE partner_capacity_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  declaration_id uuid NOT NULL,
  provider_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  requester_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  quantity numeric(14,2) NOT NULL CHECK (quantity > 0 AND quantity <= 1000000000),
  capacity_unit text NOT NULL CHECK (length(trim(capacity_unit)) BETWEEN 1 AND 40),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (provider_organization_id <> requester_organization_id),
  CHECK (window_end > window_start),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '14 days'),
  UNIQUE (id, provider_organization_id, requester_organization_id)
);
CREATE INDEX partner_capacity_reservations_declaration_idx
  ON partner_capacity_reservations(declaration_id, window_start, window_end);

CREATE TABLE partner_capacity_reservation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES partner_capacity_reservations(id) ON DELETE RESTRICT,
  provider_organization_id uuid NOT NULL,
  requester_organization_id uuid NOT NULL,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('requested','provider_approved','requester_confirmed','declined','released','consumed','expired')),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 1000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (reservation_id, provider_organization_id, requester_organization_id)
    REFERENCES partner_capacity_reservations(id, provider_organization_id, requester_organization_id) ON DELETE RESTRICT
);
-- Use wall-clock insertion time: transactions may wait on the declaration advisory lock,
-- and now() would retain the earlier transaction-start timestamp and misorder lifecycle events.
ALTER TABLE partner_capacity_reservation_events
  ALTER COLUMN created_at SET DEFAULT clock_timestamp();

CREATE INDEX partner_capacity_reservation_events_latest_idx
  ON partner_capacity_reservation_events(reservation_id, created_at DESC, id DESC);

CREATE FUNCTION require_partner_capacity_reservation_request_event() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF NOT EXISTS (SELECT 1 FROM partner_capacity_reservation_events
    WHERE reservation_id = NEW.id AND action = ''requested'') THEN
    RAISE EXCEPTION ''partner_capacity_reservation_initial_event_required'' USING ERRCODE = ''23514'';
  END IF;
  RETURN NULL;
END;
';
CREATE CONSTRAINT TRIGGER partner_capacity_reservation_initial_event_required
  AFTER INSERT ON partner_capacity_reservations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_partner_capacity_reservation_request_event();

CREATE FUNCTION guard_partner_capacity_reservation_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  reservation partner_capacity_reservations%ROWTYPE;
  declaration record;
  latest_action text;
  active_quantity numeric(14,2);
BEGIN
  SELECT * INTO reservation FROM partner_capacity_reservations WHERE id = NEW.reservation_id;
  IF NOT FOUND OR NEW.provider_organization_id <> reservation.provider_organization_id
     OR NEW.requester_organization_id <> reservation.requester_organization_id
     OR NEW.actor_organization_id NOT IN (reservation.provider_organization_id, reservation.requester_organization_id)
     OR NEW.actor_organization_id <> nullif(current_setting(''app.organization_id'', true), '''')::uuid
     OR NEW.actor_principal_id <> current_setting(''app.principal_id'', true)
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.actor_organization_id
         AND m.principal_id = NEW.actor_principal_id AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''partner_capacity_reservation_party_required'' USING ERRCODE = ''42501'';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(''partner-capacity:'' || reservation.provider_organization_id::text || '':'' || reservation.declaration_id::text, 0));
  SELECT declaration_id, organization_id, capacity_quantity, capacity_unit, window_start, window_end, share_with_network, capability, sector, geography
    INTO declaration FROM partner_capacity_events
   WHERE declaration_id = reservation.declaration_id AND action = ''declared'';
  IF NOT FOUND OR declaration.organization_id <> reservation.provider_organization_id
     OR declaration.capacity_unit <> reservation.capacity_unit
     OR reservation.window_start < declaration.window_start
     OR reservation.window_end > declaration.window_end
     OR declaration.window_end <= now() THEN
    RAISE EXCEPTION ''partner_capacity_reservation_declaration_inactive'' USING ERRCODE = ''55000'';
  END IF;
  SELECT action INTO latest_action FROM partner_capacity_reservation_events
   WHERE reservation_id = NEW.reservation_id ORDER BY created_at DESC, id DESC LIMIT 1;

  IF NEW.action = ''requested'' THEN
    IF latest_action IS NOT NULL OR NEW.actor_organization_id <> reservation.requester_organization_id
       OR reservation.expires_at <= now() OR reservation.window_start < now() OR declaration.share_with_network IS DISTINCT FROM true
       OR NOT EXISTS (SELECT 1 FROM partner_profiles p WHERE p.organization_id = declaration.organization_id
         AND p.verification_status = ''verified'' AND p.network_visibility = ''discoverable''
         AND declaration.capability = ANY(p.capabilities) AND declaration.sector = ANY(p.sectors)
         AND (declaration.geography = ANY(p.geographies) OR ''GLOBAL'' = ANY(p.geographies)))
       OR EXISTS (SELECT 1 FROM partner_capacity_events w WHERE w.declaration_id = declaration.declaration_id AND w.action = ''withdrawn'') THEN
      RAISE EXCEPTION ''partner_capacity_reservation_request_invalid'' USING ERRCODE = ''55000'';
    END IF;
    SELECT COALESCE(sum(r.quantity),0) INTO active_quantity
      FROM partner_capacity_reservations r
      JOIN LATERAL (SELECT e.action FROM partner_capacity_reservation_events e
        WHERE e.reservation_id = r.id ORDER BY e.created_at DESC, e.id DESC LIMIT 1) state ON true
     WHERE r.declaration_id = reservation.declaration_id
       AND r.id <> reservation.id
       AND tstzrange(r.window_start,r.window_end,''[)'') && tstzrange(reservation.window_start,reservation.window_end,''[)'')
       AND (state.action = ''requester_confirmed'' OR state.action = ''consumed''
         OR (state.action IN (''requested'',''provider_approved'') AND r.expires_at > now()));
    IF active_quantity + reservation.quantity > declaration.capacity_quantity THEN
      RAISE EXCEPTION ''partner_capacity_insufficient_available_quantity'' USING ERRCODE = ''23P01'';
    END IF;
  ELSIF NEW.action = ''provider_approved'' THEN
    IF latest_action IS DISTINCT FROM ''requested''
       OR NEW.actor_organization_id <> reservation.provider_organization_id
       OR reservation.expires_at <= now() OR declaration.share_with_network IS DISTINCT FROM true
       OR NOT EXISTS (SELECT 1 FROM partner_profiles p WHERE p.organization_id = declaration.organization_id
         AND p.verification_status = ''verified'' AND p.network_visibility = ''discoverable'')
       OR EXISTS (SELECT 1 FROM partner_capacity_events w WHERE w.declaration_id = declaration.declaration_id AND w.action = ''withdrawn'') THEN
      RAISE EXCEPTION ''partner_capacity_reservation_provider_approval_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''requester_confirmed'' THEN
    IF latest_action IS DISTINCT FROM ''provider_approved''
       OR NEW.actor_organization_id <> reservation.requester_organization_id
       OR reservation.expires_at <= now() THEN
      RAISE EXCEPTION ''partner_capacity_reservation_requester_confirmation_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''declined'' THEN
    IF latest_action NOT IN (''requested'',''provider_approved'')
       OR NEW.actor_organization_id <> reservation.provider_organization_id THEN
      RAISE EXCEPTION ''partner_capacity_reservation_decline_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''released'' THEN
    IF latest_action NOT IN (''requested'',''provider_approved'',''requester_confirmed'') THEN
      RAISE EXCEPTION ''partner_capacity_reservation_release_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''consumed'' THEN
    IF latest_action IS DISTINCT FROM ''requester_confirmed''
       OR NEW.actor_organization_id <> reservation.provider_organization_id THEN
      RAISE EXCEPTION ''partner_capacity_reservation_consumption_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''expired'' THEN
    IF latest_action NOT IN (''requested'',''provider_approved'')
       OR reservation.expires_at > now() THEN
      RAISE EXCEPTION ''partner_capacity_reservation_expiry_invalid'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER partner_capacity_reservation_event_guard
  BEFORE INSERT ON partner_capacity_reservation_events
  FOR EACH ROW EXECUTE FUNCTION guard_partner_capacity_reservation_event();

-- The trigger must inspect the provider's declaration and both parties across FORCE RLS.
-- Use the existing NOLOGIN BYPASSRLS governor with narrowly scoped table privileges.
GRANT SELECT ON partner_capacity_reservations, partner_capacity_reservation_events
  TO opengrant_concept_governor;
GRANT INSERT ON partner_capacity_reservation_events TO opengrant_concept_governor;
GRANT opengrant_concept_governor TO CURRENT_USER;
ALTER FUNCTION guard_partner_capacity_reservation_event()
  OWNER TO opengrant_concept_governor;


CREATE FUNCTION reject_partner_capacity_reservation_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''partner_capacity_reservation_ledger_is_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER partner_capacity_reservations_immutable
  BEFORE UPDATE OR DELETE ON partner_capacity_reservations
  FOR EACH ROW EXECUTE FUNCTION reject_partner_capacity_reservation_mutation();
CREATE TRIGGER partner_capacity_reservation_events_immutable
  BEFORE UPDATE OR DELETE ON partner_capacity_reservation_events
  FOR EACH ROW EXECUTE FUNCTION reject_partner_capacity_reservation_mutation();

ALTER TABLE partner_capacity_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_capacity_reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE partner_capacity_reservation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_capacity_reservation_events FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_capacity_reservation_party_read ON partner_capacity_reservations
  FOR SELECT USING (
    nullif(current_setting('app.organization_id', true), '')::uuid IN (provider_organization_id, requester_organization_id)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin'))
  );
CREATE POLICY partner_capacity_reservation_request_insert ON partner_capacity_reservations
  FOR INSERT WITH CHECK (
    requester_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = requester_organization_id AND m.principal_id = created_by
        AND m.role IN ('owner','admin'))
  );
CREATE POLICY partner_capacity_reservation_events_party_read ON partner_capacity_reservation_events
  FOR SELECT USING (
    (actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR provider_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR requester_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
    WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND m.principal_id = current_setting('app.principal_id', true)
      AND m.role IN ('owner','admin'))
  );

CREATE POLICY partner_capacity_reservation_events_party_insert ON partner_capacity_reservation_events
  FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
  );

