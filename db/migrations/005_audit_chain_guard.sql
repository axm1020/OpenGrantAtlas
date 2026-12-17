-- Enforce the audit hash-chain sequence at the database boundary.
ALTER TABLE audit_events
  DROP CONSTRAINT audit_events_organization_id_fkey,
  ADD CONSTRAINT audit_events_organization_id_fkey
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT;

CREATE FUNCTION validate_audit_event_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  latest_sequence bigint;
  latest_hash text;
BEGIN
  IF NEW.organization_id <> nullif(current_setting('app.organization_id', true), '')::uuid
     OR NEW.actor_principal_id <> current_setting('app.principal_id', true) THEN
    RAISE EXCEPTION 'audit_event_context_mismatch';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text, 0));

  SELECT sequence_no, event_hash
    INTO latest_sequence, latest_hash
    FROM audit_events
   WHERE organization_id = NEW.organization_id
   ORDER BY sequence_no DESC
   LIMIT 1;

  IF NEW.sequence_no <> coalesce(latest_sequence, 0) + 1 THEN
    RAISE EXCEPTION 'audit_event_sequence_mismatch';
  END IF;

  IF NEW.previous_hash IS DISTINCT FROM latest_hash THEN
    RAISE EXCEPTION 'audit_event_previous_hash_mismatch';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER audit_events_chain_guard
  BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION validate_audit_event_chain();
