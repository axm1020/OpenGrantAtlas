-- Durable, quota-aware IATI Datastore v3 ingestion with immutable source snapshots.
-- IATI records remain publisher-reported evidence, never verified grant availability.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_ingestion_worker') THEN
    CREATE ROLE opengrant_ingestion_worker NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_ingestion_admin') THEN
    CREATE ROLE opengrant_ingestion_admin NOLOGIN BYPASSRLS;
  END IF;
END
$$;

CREATE TABLE iati_ingestion_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_key text NOT NULL UNIQUE CHECK (source_key ~ '^[a-z0-9][a-z0-9._-]{2,100}$'),
  publisher_name text NOT NULL CHECK (length(trim(publisher_name)) BETWEEN 2 AND 240),
  query_text text NOT NULL CHECK (length(trim(query_text)) BETWEEN 1 AND 2000),
  page_size integer NOT NULL DEFAULT 250 CHECK (page_size BETWEEN 1 AND 1000),
  max_pages_per_run integer NOT NULL DEFAULT 10 CHECK (max_pages_per_run BETWEEN 1 AND 100),
  interval_seconds integer NOT NULL DEFAULT 86400 CHECK (interval_seconds BETWEEN 300 AND 2592000),
  min_request_interval_ms integer NOT NULL DEFAULT 1000 CHECK (min_request_interval_ms BETWEEN 200 AND 3600000),
  daily_request_limit integer NOT NULL DEFAULT 500 CHECK (daily_request_limit BETWEEN 1 AND 1000000),
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iati_ingestion_source_state (
  source_id uuid PRIMARY KEY REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  cursor_start integer NOT NULL DEFAULT 0 CHECK (cursor_start >= 0),
  lease_owner uuid,
  lease_expires_at timestamptz,
  last_run_at timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

CREATE TABLE iati_ingestion_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('running','succeeded','partial','failed','quota_deferred')),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  next_cursor_start integer CHECK (next_cursor_start IS NULL OR next_cursor_start >= 0),
  pages_processed integer NOT NULL DEFAULT 0 CHECK (pages_processed >= 0),
  records_seen integer NOT NULL DEFAULT 0 CHECK (records_seen >= 0),
  records_inserted integer NOT NULL DEFAULT 0 CHECK (records_inserted >= 0),
  records_unchanged integer NOT NULL DEFAULT 0 CHECK (records_unchanged >= 0),
  transactions_inserted integer NOT NULL DEFAULT 0 CHECK (transactions_inserted >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  failure_code text,
  request_id uuid,
  CHECK ((status = 'running') = (finished_at IS NULL))
);

CREATE INDEX iati_ingestion_runs_source_idx
  ON iati_ingestion_runs(source_id, started_at DESC);

CREATE TABLE iati_ingestion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT now(),
  gateway_key_fingerprint text NOT NULL CHECK (gateway_key_fingerprint ~ '^[a-f0-9]{64}$'),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 1000),
  query_fingerprint text NOT NULL CHECK (query_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text
);

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);
CREATE INDEX iati_ingestion_requests_gateway_quota_idx
  ON iati_ingestion_requests(gateway_key_fingerprint, requested_at DESC);

CREATE TABLE iati_ingestion_request_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE REFERENCES iati_ingestion_requests(id) ON DELETE RESTRICT,
  completed_at timestamptz NOT NULL DEFAULT now(),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  error_code text
);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(30,10) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_ingestion_request_results','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_request_results_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_request_results
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_request_results TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 1000),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  query_fingerprint text NOT NULL CHECK (query_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text
);

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(20,2) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 1000),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  query_fingerprint text NOT NULL CHECK (query_fingerprint ~ '^[a-f0-9]{64}

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);
CREATE INDEX iati_ingestion_requests_gateway_quota_idx
  ON iati_ingestion_requests(gateway_key_fingerprint, requested_at DESC);

CREATE TABLE iati_ingestion_request_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE REFERENCES iati_ingestion_requests(id) ON DELETE RESTRICT,
  completed_at timestamptz NOT NULL DEFAULT now(),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  error_code text
);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(30,10) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_ingestion_request_results','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_request_results_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_request_results
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_request_results TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 1000),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  query_fingerprint text NOT NULL CHECK (query_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text
);

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(20,2) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
),
  error_code text
);

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);
CREATE INDEX iati_ingestion_requests_gateway_quota_idx
  ON iati_ingestion_requests(gateway_key_fingerprint, requested_at DESC);

CREATE TABLE iati_ingestion_request_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE REFERENCES iati_ingestion_requests(id) ON DELETE RESTRICT,
  completed_at timestamptz NOT NULL DEFAULT now(),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  error_code text
);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(30,10) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_ingestion_request_results','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_request_results_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_request_results
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_request_results TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
),
  cursor_start integer NOT NULL CHECK (cursor_start >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 1000),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  records_returned integer CHECK (records_returned IS NULL OR records_returned >= 0),
  query_fingerprint text NOT NULL CHECK (query_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text
);

CREATE INDEX iati_ingestion_requests_quota_idx
  ON iati_ingestion_requests(source_id, requested_at DESC);

CREATE TABLE iati_activity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES iati_ingestion_sources(id) ON DELETE RESTRICT,
  iati_identifier text NOT NULL CHECK (length(trim(iati_identifier)) BETWEEN 3 AND 255),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  raw_payload jsonb NOT NULL CHECK (jsonb_typeof(raw_payload) = 'object'),
  normalized_activity jsonb NOT NULL CHECK (jsonb_typeof(normalized_activity) = 'object'),
  source_record_status text NOT NULL DEFAULT 'publisher_reported'
    CHECK (source_record_status = 'publisher_reported'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES iati_ingestion_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, iati_identifier, content_sha256)
);

CREATE INDEX iati_activity_snapshots_identifier_idx
  ON iati_activity_snapshots(iati_identifier, captured_at DESC);
CREATE INDEX iati_activity_snapshots_source_idx
  ON iati_activity_snapshots(source_id, captured_at DESC);

CREATE TABLE iati_funding_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES iati_activity_snapshots(id) ON DELETE RESTRICT,
  source_transaction_index integer NOT NULL CHECK (source_transaction_index >= 0),
  transaction_type_code text NOT NULL CHECK (length(transaction_type_code) BETWEEN 1 AND 20),
  funding_stage text NOT NULL CHECK (funding_stage IN ('commitment','disbursement','expenditure')),
  transaction_date date NOT NULL,
  value_date date,
  amount numeric(20,2) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_organization) = 'object'),
  receiver_organization jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receiver_organization) = 'object'),
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id, source_transaction_index)
);

CREATE INDEX iati_funding_transactions_stage_date_idx
  ON iati_funding_transactions(funding_stage, transaction_date DESC);
CREATE INDEX iati_funding_transactions_currency_idx
  ON iati_funding_transactions(currency, transaction_date DESC);
CREATE INDEX iati_funding_transactions_snapshot_idx
  ON iati_funding_transactions(snapshot_id);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'iati_ingestion_sources','iati_ingestion_source_state','iati_ingestion_runs',
    'iati_ingestion_requests','iati_activity_snapshots','iati_funding_transactions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY iati_activity_snapshot_public_read ON iati_activity_snapshots
  FOR SELECT USING (true);
CREATE POLICY iati_funding_transaction_public_read ON iati_funding_transactions
  FOR SELECT USING (true);

CREATE FUNCTION reject_iati_ingestion_fact_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'iati_ingestion_facts_are_immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER iati_activity_snapshots_immutable
  BEFORE UPDATE OR DELETE ON iati_activity_snapshots
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_funding_transactions_immutable
  BEFORE UPDATE OR DELETE ON iati_funding_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();
CREATE TRIGGER iati_ingestion_requests_immutable
  BEFORE UPDATE OR DELETE ON iati_ingestion_requests
  FOR EACH ROW EXECUTE FUNCTION reject_iati_ingestion_fact_mutation();

GRANT SELECT ON iati_ingestion_sources TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_runs TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_ingestion_requests TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_activity_snapshots TO opengrant_ingestion_worker;
GRANT SELECT, INSERT ON iati_funding_transactions TO opengrant_ingestion_worker;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_sources TO opengrant_ingestion_admin;
GRANT SELECT, INSERT, UPDATE ON iati_ingestion_source_state TO opengrant_ingestion_admin;
