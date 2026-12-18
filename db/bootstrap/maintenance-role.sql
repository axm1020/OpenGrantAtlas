-- Least-privilege role for the scheduled public-source reachability monitor.
DO $bootstrap$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_maintenance') THEN
    CREATE ROLE opengrant_maintenance
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE opengrant_maintenance
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$bootstrap$;

GRANT USAGE ON SCHEMA public TO opengrant_maintenance;
GRANT SELECT ON opportunities, opportunity_snapshots, opportunity_review_events TO opengrant_maintenance;
GRANT UPDATE (
  source_health_status,
  last_source_check_at,
  last_source_http_status,
  verification_status,
  last_verified_at,
  next_review_at,
  source_review_status,
  source_review_reason,
  source_reviewed_by,
  source_reviewed_at,
  source_review_notes
) ON opportunities TO opengrant_maintenance;
GRANT INSERT ON opportunity_snapshots, opportunity_review_events TO opengrant_maintenance;

-- Persist deterministic candidates from immutable source snapshots and stale verified facts on source change.
GRANT SELECT, INSERT ON opportunity_signal_candidates TO opengrant_maintenance;
GRANT SELECT ON opportunity_signals TO opengrant_maintenance;
GRANT UPDATE (is_current) ON opportunity_signals TO opengrant_maintenance;
