import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("partner registry migration enforces tenant isolation and opt-in discovery", async () => {
  const sql = await readFile(resolve("db/migrations/020_partner_registry_and_conflict_disclosures.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_profiles/);
  assert.match(sql, /network_visibility IN \('private', 'discoverable'\)/);
  assert.match(sql, /verification_status IN \('unverified', 'pending_review', 'verified', 'rejected', 'stale'\)/);
  assert.match(sql, /ALTER TABLE partner_profiles FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /partner_profiles_tenant_read/);
  assert.match(sql, /CREATE POLICY partner_profiles_tenant_read/);
  assert.match(sql, /CREATE VIEW partner_directory_public WITH \(security_barrier = true\)/);
  assert.match(sql, /network_visibility = 'discoverable'\s+AND verification_status = 'verified'/);
  assert.match(sql, /partner_profiles_admin_insert/);
  assert.match(sql, /partner_profiles_admin_update/);
  assert.match(sql, /jsonb_array_length\(evidence\) <= 50/);
  assert.match(sql, /CREATE INDEX partner_profiles_discovery_idx/);
  assert.match(sql, /partner_profiles_sectors_gin_idx/);
  assert.match(sql, /partner_profiles_geographies_gin_idx/);
  assert.match(sql, /partner_profiles_capabilities_gin_idx/);
});

test("partner conflict disclosures are tenant-private, append-only, and idempotency-keyed", async () => {
  const sql = await readFile(resolve("db/migrations/020_partner_registry_and_conflict_disclosures.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_conflict_disclosure_events/);
  assert.match(sql, /idempotency_key uuid NOT NULL UNIQUE/);
  assert.match(sql, /request_fingerprint text NOT NULL CHECK \(request_fingerprint ~ '\^\[a-f0-9\]\{64\}\$'\)/);
  assert.match(sql, /partner_conflict_disclosure_tenant_read/);
  assert.match(sql, /partner_conflict_disclosure_admin_insert/);
  assert.match(sql, /ALTER TABLE partner_conflict_disclosure_events FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE TRIGGER partner_conflict_disclosure_events_immutable/);
  assert.match(sql, /partner_conflict_disclosure_events_are_append_only/);
});

test("runtime role receives no mutation privileges on conflict disclosure history", async () => {
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(grants, /GRANT SELECT, INSERT ON partner_conflict_disclosure_events TO opengrant_runtime/);
  assert.match(grants, /GRANT INSERT/);
  assert.match(grants, /GRANT SELECT ON partner_profile_verification_events TO opengrant_runtime/);
  assert.doesNotMatch(grants, /verification_status[^;]*ON partner_profiles/);
  assert.match(grants, /CREATE ROLE opengrant_directory_reader/);
  assert.match(grants, /BYPASSRLS/);
  assert.match(grants, /ALTER VIEW partner_directory_public OWNER TO opengrant_directory_reader/);
  assert.match(grants, /GRANT opengrant_directory_reader TO CURRENT_USER/);
  assert.match(grants, /REVOKE opengrant_directory_reader FROM CURRENT_USER/);
  assert.match(grants, /REVOKE CREATE ON SCHEMA public FROM opengrant_directory_reader/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*partner_conflict_disclosure_events/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*partner_conflict_disclosure_events/);
});

test("partner verification ledger is curator-only and immutable", async () => {
  const sql = await readFile(resolve("db/migrations/020_partner_registry_and_conflict_disclosures.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/reviewer-role.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_profile_verification_events/);
  assert.match(sql, /profile_snapshot jsonb NOT NULL/);
  assert.match(sql, /partner_profiles_reviewer_read/);
  assert.match(sql, /partner_profiles_reviewer_update/);
  assert.match(sql, /partner_profile_verification_reviewer_insert/);
  assert.match(sql, /partner_profile_verification_tenant_admin_read/);
  assert.match(sql, /pg_has_role\(current_user, 'opengrant_reviewer', 'member'\)/);
  assert.match(sql, /partner_profile_verification_events_are_append_only/);
  assert.match(grants, /GRANT UPDATE \(verification_status, updated_at\) ON partner_profiles TO opengrant_reviewer/);
  assert.match(grants, /CREATE ROLE opengrant_reviewer/);
  assert.match(grants, /GRANT SELECT, INSERT ON partner_profile_verification_events TO opengrant_reviewer/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*partner_profile_verification_events/);
});

test("partner capacity migration enforces append-only tenant-private declarations", async () => {
  const sql = await readFile(resolve("db/migrations/021_partner_capacity_governance.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(sql, /CREATE TABLE partner_capacity_events/);
  assert.match(sql, /share_with_network boolean NOT NULL DEFAULT false/);
  assert.match(sql, /partner_capacity_event_guard/);
  assert.match(sql, /partner_capacity_single_withdrawal_idx/);
  assert.match(sql, /partner_capacity_network_sharing_requires_verified_profile/);
  assert.match(sql, /partner_capacity_events_are_append_only/);
  assert.match(sql, /partner_capacity_tenant_read/);
  assert.match(sql, /partner_capacity_tenant_insert/);
  assert.match(sql, /window_end <= window_start \+ interval '366 days'/);
  assert.match(grants, /GRANT SELECT, INSERT ON partner_capacity_events TO opengrant_runtime/);
});

test("opportunity candidate revisions and originator approvals are immutable and version-bound", async () => {
  const sql = await readFile(resolve("db/migrations/022_candidate_originator_approvals.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(sql, /CREATE TABLE funding_program_concept_revisions/);
  assert.match(sql, /snapshot_sha256 text NOT NULL CHECK/);
  assert.match(sql, /CREATE TABLE funding_program_concept_originators/);
  assert.match(sql, /CREATE TABLE funding_program_concept_approval_events/);
  assert.match(sql, /funding_program_concept_approval_immutable/);
  assert.match(sql, /funding_program_concept_revision_immutable/);
  assert.match(sql, /record_funding_program_concept_approval/);
  assert.match(sql, /get_funding_program_concept_approval_summary/);
  assert.match(sql, /originator_admin_approval_required/);
  assert.match(sql, /organization_is_not_a_candidate_originator/);
  assert.match(sql, /candidate_revision_snapshot_mismatch/);
  assert.match(sql, /candidate_source_consent_or_evidence_no_longer_active/);
  assert.match(sql, /source_access_valid boolean/);
  assert.match(sql, /candidate_owner_access_required/);
  assert.match(sql, /target_action = ''approved'' AND EXISTS/);
  assert.match(sql, /BYPASSRLS/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor/);
  assert.match(sql, /ALTER TABLE funding_program_concept_approval_events FORCE ROW LEVEL SECURITY/);
  assert.match(grants, /GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*funding_program_concept_approval_events/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*funding_program_concept_approval_events/);
});

test("candidate originator approval migration uses a narrowly privileged RLS governor", async () => {
  const sql = await readFile(resolve("db/migrations/022_candidate_originator_approvals.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(sql, /ALTER TABLE funding_program_concepts[\s\S]*ADD COLUMN idempotency_key uuid/);
  assert.match(sql, /CREATE TABLE funding_program_concept_revisions/);
  assert.match(sql, /CREATE TABLE funding_program_concept_originators/);
  assert.match(sql, /CREATE TABLE funding_program_concept_approval_events/);
  assert.match(sql, /funding_program_concept_approval_immutable/);
  assert.match(sql, /funding_program_concept_revision_immutable/);
  assert.match(sql, /record_funding_program_concept_approval/);
  assert.match(sql, /get_funding_program_concept_approval_summary/);
  assert.match(sql, /originator_admin_approval_required/);
  assert.match(sql, /organization_is_not_a_candidate_originator/);
  assert.match(sql, /candidate_revision_snapshot_mismatch/);
  assert.match(sql, /BYPASSRLS/);
  assert.match(sql, /GRANT UPDATE \(lifecycle_state, updated_at\) ON funding_program_concepts TO opengrant_concept_governor/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM opengrant_concept_governor/);
  assert.match(sql, /ALTER TABLE funding_program_concept_approval_events FORCE ROW LEVEL SECURITY/);
  assert.match(grants, /GRANT SELECT, INSERT ON funding_program_concept_revisions TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT, INSERT ON funding_program_concept_originators TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT ON funding_program_concept_approval_events TO opengrant_runtime/);
  assert.match(grants, /REVOKE UPDATE \(title, concept, source_need_ids, lifecycle_state, version, updated_at\)[\s\S]*FROM opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*funding_program_concept_approval_events/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*funding_program_concept_approval_events/);
});

test("candidate-bound partner invitations enforce bilateral, tenant-scoped, immutable governance", async () => {
  const sql = await readFile(resolve("db/migrations/023_candidate_partner_invitations.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(sql, /CREATE TABLE opportunity_partner_invitations/);
  assert.match(sql, /CREATE TABLE opportunity_partner_invitation_events/);
  assert.match(sql, /candidate_snapshot_sha256/);
  assert.match(sql, /partner_profile_updated_at/);
  assert.match(sql, /scope_snapshot jsonb/);
  assert.match(sql, /due_diligence_snapshot jsonb/);
  assert.match(sql, /opportunity_partner_invitations_owner_insert/);
  assert.match(sql, /opportunity_partner_invitations_party_read/);
  assert.match(sql, /opportunity_partner_invitation_event_guard/);
  assert.match(sql, /partner_invitation_conflict_declaration_required/);
  assert.match(sql, /partner_invitation_recipient_conflict_review_required/);
  assert.match(sql, /partner_invitation_originator_conflict_review_required/);
  assert.match(sql, /m.role IN \(''owner'',''admin''\)/);
  assert.match(sql, /latest_action IS DISTINCT FROM ''sent''/);
  assert.match(sql, /candidate_state IS DISTINCT FROM ''approved''/);
  assert.match(sql, /partner_invitation_candidate_source_access_stale/);
  assert.match(sql, /partner_invitation_partner_profile_stale/);
  assert.match(sql, /opportunity_partner_invitations_immutable/);
  assert.match(sql, /opportunity_partner_invitation_events_immutable/);
  assert.match(sql, /latest_action NOT IN \(''sent'', ''accepted''\)/);
  assert.match(grants, /GRANT SELECT, INSERT ON opportunity_partner_invitations TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT, INSERT ON opportunity_partner_invitation_events TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*opportunity_partner_invitation/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*opportunity_partner_invitation/);
});

test("partner scope negotiations are bilateral, append-only, versioned, and runtime least-privileged", async () => {
  const sql = await readFile(resolve("db/migrations/025_partner_scope_negotiation.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  assert.match(sql, /CREATE TABLE opportunity_partner_scope_proposals/);
  assert.match(sql, /CREATE TABLE opportunity_partner_scope_proposal_events/);
  assert.match(sql, /UNIQUE \(invitation_id, proposal_version\)/);
  assert.match(sql, /opportunity_partner_scope_proposals_party_read/);
  assert.match(sql, /opportunity_partner_scope_proposals_party_insert/);
  assert.match(sql, /proposer_organization_id IS DISTINCT FROM nullif/);
  assert.match(sql, /partner_scope_negotiation_not_active/);
  assert.match(sql, /partner_scope_counterproposal_required/);
  assert.match(sql, /latest_proposal_actor IS DISTINCT FROM NEW.proposer_organization_id/);
  assert.match(sql, /partner_scope_candidate_source_access_stale/);
  assert.match(sql, /partner_scope_partner_profile_stale/);
  assert.match(sql, /partner_scope_conflict_declaration_required/);
  assert.match(sql, /partner_scope_conflict_review_required/);
  assert.match(sql, /opportunity_partner_scope_proposals_immutable/);
  assert.match(sql, /opportunity_partner_scope_events_immutable/);
  assert.match(sql, /guard_opportunity_partner_scope_idempotency/);
  assert.match(grants, /GRANT SELECT, INSERT ON opportunity_partner_scope_proposals TO opengrant_runtime/);
  assert.match(grants, /GRANT SELECT, INSERT ON opportunity_partner_scope_proposal_events TO opengrant_runtime/);
  assert.doesNotMatch(grants, /GRANT UPDATE[^;]*opportunity_partner_scope/);
  assert.doesNotMatch(grants, /GRANT DELETE[^;]*opportunity_partner_scope/);
});


test("funder engagement, commitment, and disbursement ledgers are tenant-isolated and immutable", async () => {
  const sql = await readFile(resolve("db/migrations/026_funder_commitment_disbursement_lifecycle.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  const tables = [
    "opportunity_funder_engagements",
    "opportunity_funder_engagement_events",
    "opportunity_funding_commitments",
    "opportunity_funding_commitment_events",
    "opportunity_funding_disbursements",
    "opportunity_funding_disbursement_events"
  ];
  for (const table of tables) {
    assert.match(sql, new RegExp("CREATE TABLE " + table));
    assert.match(sql, new RegExp("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY"));
    assert.match(sql, new RegExp("ALTER TABLE " + table + " FORCE ROW LEVEL SECURITY"));
    assert.match(grants, new RegExp("GRANT SELECT, INSERT ON " + table + " TO opengrant_runtime"));
    assert.doesNotMatch(grants, new RegExp("GRANT (?:UPDATE|DELETE)[^;]*" + table));
  }
  assert.match(sql, /funder_engagement_candidate_not_currently_approved/);
  assert.match(sql, /funding_commitment_funder_proposal_required/);
  assert.match(sql, /funding_agreement_requires_matching_dual_party_confirmation/);
  assert.match(sql, /funding_disbursement_requires_executed_commitment_and_available_balance/);
  assert.match(sql, /funding_disbursement_paid_precondition_invalid/);
  assert.match(sql, /opportunity_funding_ledger_is_immutable/);
  assert.doesNotMatch(sql, /UPDATE opportunity_funding_commitments SET/);
  assert.doesNotMatch(sql, /UPDATE opportunity_funding_disbursements SET/);
});

test("coalition agreement and execution ledger is dual-party approved, immutable, evidence-backed, and tenant-isolated", async () => {
  const sql = await readFile(resolve("db/migrations/025_partner_scope_negotiation.sql"), "utf8");
  const grants = await readFile(resolve("db/bootstrap/runtime-role.sql"), "utf8");
  const tables = [
    "opportunity_partner_scope_agreements",
    "opportunity_partner_scope_agreement_events",
    "coalition_execution_workspaces",
    "coalition_execution_milestones",
    "coalition_execution_milestone_events",
    "coalition_execution_evidence",
    "coalition_execution_evidence_review_events",
    "coalition_execution_outcomes"
  ];
  for (const table of tables) {
    assert.match(sql, new RegExp("CREATE TABLE " + table));
    assert.match(sql, new RegExp("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY"));
    assert.match(sql, new RegExp("ALTER TABLE " + table + " FORCE ROW LEVEL SECURITY"));
  }
  assert.match(sql, /coalition_agreement_requires_accepted_final_scope/);
  assert.match(sql, /coalition_agreement_originator_approval_order_invalid/);
  assert.match(sql, /coalition_agreement_partner_approval_order_invalid/);
  assert.match(sql, /coalition_execution_requires_dual_party_scope_approval/);
  assert.match(sql, /coalition_milestone_responsible_party_required/);
  assert.match(sql, /coalition_milestone_accept_transition_invalid/);
  assert.match(sql, /coalition_evidence_review_precondition_invalid/);
  assert.doesNotMatch(sql, /UPDATE coalition_execution_evidence SET review_status/);
  assert.match(sql, /CREATE POLICY coalition_workspace_party_insert/);
  assert.match(sql, /CREATE POLICY coalition_milestone_party_insert[\s\S]*w.status = 'active'/);
  assert.match(sql, /coalition_outcome_party_insert[\s\S]*coalition_execution_evidence_review_events/);
  assert.match(sql, /coalition_outcome_requires_accepted_evidence/);
  assert.match(sql, /CREATE POLICY coalition_workspace_party_insert/);
  assert.doesNotMatch(sql, /CREATE POLICY coalition_workspace_owner_insert/);
  assert.doesNotMatch(sql, /UPDATE coalition_execution_evidence SET review_status/);
  assert.match(sql, /coalition_outcome_party_insert[\s\S]*coalition_execution_evidence_review_events/);
  assert.match(sql, /coalition_milestone_party_insert[\s\S]*w.status = 'active'/);
  assert.match(sql, /coalition_execution_records_are_immutable/);
  for (const table of tables) {
    assert.match(grants, new RegExp("GRANT SELECT, INSERT ON " + table + " TO opengrant_runtime"));
    assert.doesNotMatch(grants, new RegExp("GRANT (?:UPDATE|DELETE)[^;]*" + table));
  }
});
