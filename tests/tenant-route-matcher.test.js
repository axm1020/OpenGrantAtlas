import test from "node:test";
import assert from "node:assert/strict";
import { isTenantApiRoute } from "../src/api/tenant-route-matcher.js";

test("tenant route matcher recognizes tenant-scoped collection endpoints", () => {
  for (const path of [
    "/api/projects", "/api/needs", "/api/opportunity-candidates",
    "/api/partner-capacity", "/api/partner-capacity-reservations",
    "/api/funding-commitments", "/api/coalition-execution-workspaces",
    "/api/network/insights", "/api/compliance/summary"
  ]) assert.equal(isTenantApiRoute(path), true, path);
});

test("tenant route matcher recognizes constrained lifecycle endpoints", () => {
  assert.equal(isTenantApiRoute("/api/partner-capacity/00000000-0000-4000-8000-000000000001/withdraw"), true);
  assert.equal(isTenantApiRoute("/api/partner-capacity-reservations/00000000-0000-4000-8000-000000000001/confirm"), true);
  assert.equal(isTenantApiRoute("/api/opportunity-candidates/00000000-0000-4000-8000-000000000001/approvals"), true);
  assert.equal(isTenantApiRoute("/api/coalition-execution-milestones/00000000-0000-4000-8000-000000000001/accept"), true);
});

test("tenant route matcher rejects public, reviewer, malformed and unrelated paths", () => {
  for (const path of [
    "/", "/api/health", "/api/ready", "/api/matching",
    "/api/source-reviews", "/api/partner-capacity-reservations/not-a-uuid/confirm",
    "/api/partner-capacity-reservations/00000000-0000-4000-8000-000000000001/delete",
    null, undefined, 42
  ]) assert.equal(isTenantApiRoute(path), false, String(path));
});


test("tenant route matcher covers every extracted lifecycle route family", () => {
  const tenantPaths = [
    "/api/audit", "/api/audit/verify",
    "/api/compliance/assessments", "/api/compliance/assessments/00000000-0000-4000-8000-000000000001/tasks/00000000-0000-4000-8000-000000000002/evidence",
    "/api/compliance/evidence/00000000-0000-4000-8000-000000000001/review",
    "/api/needs/00000000-0000-4000-8000-000000000001/delivery-partners",
    "/api/needs/00000000-0000-4000-8000-000000000001/sharing-consents",
    "/api/needs/00000000-0000-4000-8000-000000000001/sharing-consents/public/revoke",
    "/api/opportunity-candidates/00000000-0000-4000-8000-000000000001/partner-invitations",
    "/api/opportunity-candidates/00000000-0000-4000-8000-000000000001/revisions",
    "/api/opportunity-candidates/00000000-0000-4000-8000-000000000001/source-amendments",
    "/api/opportunity-candidates/00000000-0000-4000-8000-000000000001/source-amendments/00000000-0000-4000-8000-000000000002/approvals",
    "/api/partner-invitations",
    "/api/partner-invitations/00000000-0000-4000-8000-000000000001/respond",
    "/api/partner-invitations/00000000-0000-4000-8000-000000000001/scope-proposals",
    "/api/partner-invitations/00000000-0000-4000-8000-000000000001/scope-agreement",
    "/api/partner-scope-proposals/00000000-0000-4000-8000-000000000001/accept",
    "/api/scope-agreements/00000000-0000-4000-8000-000000000001/approve-originator",
    "/api/funder-engagements",
    "/api/funder-engagements/00000000-0000-4000-8000-000000000001/submit-due-diligence",
    "/api/funding-commitments",
    "/api/funding-commitments/00000000-0000-4000-8000-000000000001/disbursements",
    "/api/funding-disbursements/00000000-0000-4000-8000-000000000001/reverse",
    "/api/coalition-execution-workspaces",
    "/api/coalition-execution-workspaces/00000000-0000-4000-8000-000000000001/independent-verifications",
    "/api/coalition-execution-milestones/00000000-0000-4000-8000-000000000001/submit",
    "/api/coalition-execution-evidence/00000000-0000-4000-8000-000000000001/review",
    "/api/partner-profile",
    "/api/partner-profile/verification-history",
    "/api/partners/discoverable",
    "/api/partner-conflicts"
  ];
  for (const path of tenantPaths) assert.equal(isTenantApiRoute(path), true, path);
});

test("tenant route matcher rejects unsupported lifecycle actions and malformed identifiers", () => {
  for (const path of [
    "/api/partner-invitations/not-a-uuid/respond",
    "/api/partner-scope-proposals/00000000-0000-4000-8000-000000000001/delete",
    "/api/scope-agreements/00000000-0000-4000-8000-000000000001/approve",
    "/api/funder-engagements/00000000-0000-4000-8000-000000000001/delete",
    "/api/funding-disbursements/00000000-0000-4000-8000-000000000001/approve",
    "/api/coalition-execution-milestones/00000000-0000-4000-8000-000000000001/delete"
  ]) assert.equal(isTenantApiRoute(path), false, path);
});
