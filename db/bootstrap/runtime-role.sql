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

DO $reviewer_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_reviewer') THEN
    CREATE ROLE opengrant_reviewer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE opengrant_reviewer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$reviewer_role$;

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

-- Demand-side intelligence records remain tenant-scoped and append evidence provenance.
GRANT SELECT, INSERT, UPDATE (title, problem_statement, category, geographies,
  requested_capabilities, urgency, beneficiary_estimate, budget_currency,
  budget_min, budget_max, budget_basis, status, updated_at)
  ON unfunded_needs TO opengrant_runtime;
GRANT SELECT, INSERT ON need_evidence TO opengrant_runtime;
GRANT SELECT, INSERT ON need_sharing_consent_events TO opengrant_runtime;
GRANT SELECT, INSERT ON need_consortium_invitation_events TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION is_current_consortium_consent(uuid, uuid, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION is_current_consortium_consent_for_source(uuid, uuid, uuid, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION can_access_shared_need(uuid, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION is_public_shared_need(uuid, uuid) TO opengrant_runtime;
GRANT SELECT, INSERT ON organization_capabilities TO opengrant_runtime;
GRANT UPDATE (description, capability_tags, sectors, geographies,
  availability_status, sharing_scope, evidence_url, evidence_hash, updated_at)
  ON organization_capabilities TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concepts TO opengrant_runtime;
GRANT UPDATE (title, concept, source_need_ids, lifecycle_state, version, updated_at)
  ON funding_program_concepts TO opengrant_runtime;
REVOKE UPDATE (title, concept, source_need_ids, lifecycle_state, version, updated_at)
  ON funding_program_concepts FROM opengrant_runtime;

GRANT SELECT ON opportunity_signals TO opengrant_runtime;

-- Partner trust records are private to each tenant; disclosure history is append-only.
GRANT SELECT ON partner_profiles TO opengrant_runtime;
GRANT INSERT (organization_id, public_name, legal_name, website_url, sectors, geographies,
  capabilities, network_visibility, evidence, created_by, updated_by)
  ON partner_profiles TO opengrant_runtime;
GRANT UPDATE (public_name, legal_name, website_url, sectors, geographies,
  capabilities, network_visibility, evidence, updated_by, updated_at)
  ON partner_profiles TO opengrant_runtime;
GRANT SELECT, INSERT ON partner_conflict_disclosure_events TO opengrant_runtime;

GRANT SELECT ON partner_directory_public TO opengrant_runtime;
GRANT SELECT ON partner_capacity_directory_public TO opengrant_runtime;

-- The public directory view is owned by a dedicated NOLOGIN read-only role.
-- BYPASSRLS is confined to this role so its security-barrier view can project
-- explicitly discoverable, verified rows while the base table stays tenant-private.
DO $directory_reader$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengrant_directory_reader') THEN
    CREATE ROLE opengrant_directory_reader
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  ELSE
    ALTER ROLE opengrant_directory_reader
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END
$directory_reader$;

GRANT USAGE, CREATE ON SCHEMA public TO opengrant_directory_reader;
GRANT SELECT ON partner_profiles TO opengrant_directory_reader;
GRANT opengrant_directory_reader TO CURRENT_USER;
ALTER VIEW partner_directory_public OWNER TO opengrant_directory_reader;
REVOKE opengrant_directory_reader FROM CURRENT_USER;
REVOKE CREATE ON SCHEMA public FROM opengrant_directory_reader;

GRANT SELECT ON partner_profile_verification_events TO opengrant_runtime;

GRANT SELECT, INSERT ON partner_capacity_events TO opengrant_runtime;

-- Opportunity candidate revision and cross-originator approval ledger.
GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime;
GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_approval(uuid, uuid, integer, text, text, uuid, text, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION get_funding_program_concept_approval_summary(uuid, uuid, integer) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION revise_funding_program_concept(uuid, uuid, integer, text, jsonb, text, uuid, text, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION get_funding_program_concept_source_amendment_context(uuid, uuid, integer, text, uuid[]) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION create_funding_program_concept_source_amendment(uuid, uuid, integer, text, uuid[], uuid[], text, text, text, uuid, text, uuid) TO opengrant_runtime;
GRANT EXECUTE ON FUNCTION record_funding_program_concept_source_amendment_decision(uuid, text, text, uuid, text, uuid) TO opengrant_runtime;
GRANT SELECT ON funding_program_concept_source_amendments,
  funding_program_concept_source_amendment_events TO opengrant_runtime;

-- Candidate-bound partner invitation ledger.
GRANT SELECT, INSERT ON opportunity_partner_invitations TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_invitation_events TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_proposals TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_proposal_events TO opengrant_runtime;
-- Coalition agreement and execution workspace grants. Runtime cannot mutate committed records.
GRANT SELECT, INSERT ON opportunity_partner_scope_agreements TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_agreement_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_workspaces TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_milestones TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_milestone_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_evidence TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_evidence_review_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_outcomes TO opengrant_runtime;
-- Public IATI snapshots and normalized funding-flow evidence are read-only to application tenants.
GRANT SELECT ON iati_activity_snapshots, iati_funding_transactions TO opengrant_runtime;

-- Funder engagement, commitment, and disbursement evidence ledger.
GRANT SELECT, INSERT ON opportunity_funder_engagements TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_funder_engagement_events TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_funding_commitments TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_funding_commitment_events TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_funding_disbursements TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_funding_disbursement_events TO opengrant_runtime;

-- Partner scope negotiation ledger; runtime writes are insert-only.
GRANT SELECT, INSERT ON opportunity_partner_scope_proposals TO opengrant_runtime;
GRANT SELECT, INSERT ON opportunity_partner_scope_proposal_events TO opengrant_runtime;

-- Independent evaluator appointments and immutable verification findings.
GRANT SELECT, INSERT ON coalition_execution_evaluator_authorization_events TO opengrant_runtime;
GRANT SELECT, INSERT ON coalition_execution_independent_verifications TO opengrant_runtime;

-- Capacity reservations are append-only tenant-party ledgers; lifecycle writes are insert-only.
GRANT SELECT, INSERT ON partner_capacity_reservations,
  partner_capacity_reservation_events TO opengrant_runtime;
