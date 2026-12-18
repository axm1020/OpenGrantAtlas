-- Durable, quota-aware IATI Datastore v3 ingestion with immutable source snapshots.
-- IATI records remain publisher-reported evidence, never verified grant availability.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_ingestion_worker') THEN
    CREATE ROLE opengrant_ingestion_worker NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_ingestion_admin') THEN
    CREATE ROLE opengrant_ingestion_admin NOLOGIN;
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA public TO opengrant_ingestion_worker, opengrant_ingestion_admin;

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
  status text NOT NULL CHECK (status IN ('running','succeeded','partial','failed','quota_deferred')
