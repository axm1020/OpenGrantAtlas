-- Source snapshots are evidence records, not mutable catalogue rows.
CREATE FUNCTION reject_opportunity_snapshot_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'opportunity_snapshots_are_append_only';
END;
$$;

CREATE TRIGGER opportunity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON opportunity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_snapshot_mutation();
