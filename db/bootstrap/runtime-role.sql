-- Execute once with a database administrator after migrations.
-- This role must never own protected tables or bypass row-level security.
DO $bootstrap$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_runtime') THEN
    CREATE ROLE opengrant_runtime
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE opengrant_runtime
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$bootstrap$;

GRANT USAGE ON SCHEMA public TO opengrant_runtime;

GRANT SELECT ON organizations, organization_memberships,
  funders, opportunities, opportunity_snapshots TO opengrant_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON projects TO opengrant_runtime;
GRANT SELECT, INSERT ON project_evidence, match_runs TO opengrant_runtime;

-- Membership provisioning and catalogue curation remain privileged workflows.

GRANT SELECT, INSERT ON audit_events TO opengrant_runtime;
GRANT SELECT, INSERT ON compliance_assessments, compliance_tasks TO opengrant_runtime;
GRANT UPDATE (updated_at) ON compliance_assessments TO opengrant_runtime;
GRANT UPDATE (status, reviewer_approved_not_applicable, owner, due_date,
  estimated_hours, estimated_effort_cost, currency, version, updated_by, updated_at)
  ON compliance_tasks TO opengrant_runtime;

GRANT SELECT, INSERT ON compliance_task_evidence TO opengrant_runtime;
GRANT UPDATE (review_status, reviewed_by, reviewed_at, review_note) ON compliance_task_evidence TO opengrant_runtime;
