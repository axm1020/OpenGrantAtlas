-- Append-only IATI Datastore ingestion snapshots. Imported records remain publisher-reported evidence.
CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_identifier text NOT NULL CHECK (length(trim(activity_identifier)) BETWEEN 3 AND 255),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  standard_version text CHECK (standard_version IS NULL OR length(standard_version) <= 20),
  reporting_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(reporting_organization) = 'object'),
  activity jsonb NOT NULL CHECK (jsonb_typeof(activity) = 'object' AND octet_length(activity::text) <= 2000000),
  provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object' AND octet_length(provenance::text) <= 12000),
  source_endpoint text NOT NULL CHECK (source_endpoint = 'https://api.iatistandard.org/datastore/activity/select'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (activity_identifier, content_hash)
);
CREATE INDEX iati_activity_snapshots_latest_idx
  ON iati_activity_snapshots(activity_identifier, captured_at DESC, id DESC);
ALTER TABLE iati_activity_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE iati_activity_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY iati_activity_snapshots_runtime_read ON iati_activity_snapshots
  FOR SELECT USING (current_user = 'opengrant_runtime');
CREATE POLICY iati_activity_snapshots_runtime_insert ON iati_activity_snapshots
  FOR INSERT WITH CHECK (current_user = 'opengrant_runtime');
CREATE FUNCTION prevent_iati_snapshot_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_activity_snapshots_are_append_only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER iati_activity_snapshots_no_update
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION prevent_iati_snapshot_mutation();
