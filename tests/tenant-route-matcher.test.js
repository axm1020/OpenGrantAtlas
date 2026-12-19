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
