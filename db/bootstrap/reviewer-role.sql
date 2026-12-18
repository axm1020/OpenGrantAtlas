-- Dedicated least-privilege connection for the OIDC-protected curator API and CLI.
DO $bootstrap$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_reviewer') THEN
    CREATE ROLE opengrant_reviewer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE opengrant_reviewer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$bootstrap$;

GRANT USAGE ON SCHEMA public TO opengrant_reviewer;
-- Needed to evaluate tenant-member RLS predicates while curator-only policies grant review access.
GRANT SELECT ON organization_memberships TO opengrant_reviewer;
GRANT SELECT ON opportunities, opportunity_snapshots, funders TO opengrant_reviewer;
GRANT UPDATE (
  source_review_status,
  source_review_reason,
  source_reviewed_by,
  source_reviewed_at,
  source_review_notes
) ON opportunities TO opengrant_reviewer;
GRANT SELECT, INSERT ON opportunity_review_events TO opengrant_reviewer;

-- Independent review of submitted need evidence; content and source hashes remain immutable.
GRANT SELECT ON unfunded_needs, need_evidence, need_evidence_review_events TO opengrant_reviewer;
GRANT EXECUTE ON FUNCTION can_access_shared_need(uuid, uuid) TO opengrant_reviewer;
GRANT UPDATE (review_status, reviewed_by, reviewed_at, review_note)
  ON need_evidence TO opengrant_reviewer;
GRANT INSERT ON need_evidence_review_events TO opengrant_reviewer;

-- Curators independently review extracted funding signals and publish verified projections.
GRANT SELECT ON opportunity_signal_candidates TO opengrant_reviewer;
GRANT UPDATE (review_status, reviewed_by, reviewed_at, review_note)
  ON opportunity_signal_candidates TO opengrant_reviewer;
GRANT SELECT, INSERT ON opportunity_signal_review_events TO opengrant_reviewer;
GRANT SELECT, INSERT ON opportunity_signals TO opengrant_reviewer;
GRANT UPDATE (is_current) ON opportunity_signals TO opengrant_reviewer;


-- Independent partner profile verification; reviewers cannot edit profile facts or evidence.
GRANT SELECT ON partner_profiles TO opengrant_reviewer;
GRANT UPDATE (verification_status, updated_at) ON partner_profiles TO opengrant_reviewer;
GRANT SELECT, INSERT ON partner_profile_verification_events TO opengrant_reviewer;
