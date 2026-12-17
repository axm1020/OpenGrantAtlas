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
GRANT SELECT ON opportunities, opportunity_snapshots TO opengrant_maintenance;
GRANT UPDATE (
  source_health_status,
  last_source_check_at,
  last_source_http_status,
  verification_status,
  last_verified_at,
  next_review_at
) ON opportunities TO opengrant_maintenance;
GRANT INSERT ON opportunity_snapshots TO opengrant_maintenance;
