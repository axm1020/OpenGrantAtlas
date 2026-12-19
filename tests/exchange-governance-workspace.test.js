import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [html, catalogueApp, exchangeApp] = await Promise.all([
  readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  readFile(new URL("../public/app.js", import.meta.url), "utf8"),
  readFile(new URL("../public/exchange.js", import.meta.url), "utf8")
]);
const app = catalogueApp + "\\n" + exchangeApp;

test("exchange workspace exposes candidate approval and bilateral scope governance forms", () => {
  for (const id of [
    "candidateCreateForm", "candidateRevisionForm", "capacityWithdrawForm", "capacityReservationCreateForm", "capacityReservationTransitionForm", "candidateApprovalForm", "scopeProposalForm", "scopeTransitionForm",
    "scopeAgreementForm", "scopeAgreementTransitionForm", "executionReadForm", "executionMilestoneForm", "executionMilestoneTransitionForm", "executionEvidenceForm", "executionOutcomeForm", "executionEvidenceReviewForm", "executionEvaluatorAuthorizationForm", "executionIndependentVerificationForm"
  ]) assert.match(html, new RegExp('id="' + id + '"'));
});

test("governance actions use the existing tenant APIs and idempotency protection", () => {
  for (const route of [
    "/api/opportunity-candidates", "/revisions", "/api/partner-capacity/", "/withdraw", "/approvals", "/scope-proposals", "/partner-scope-proposals/",
    "/scope-agreement", "/scope-agreements/", "/api/partner-capacity-reservations"
  ]) assert.ok(app.includes(route), "missing route " + route);
  assert.equal((app.match(/idempotency: true/g) || []).length >= 5, true);
  assert.match(app, /snapshotSha256/);
  assert.match(app, /sourceNeedIds/);
  assert.match(app, /expectedVersion/);
  assert.match(app, /candidateOwnerOrganizationId/);
  assert.match(app, /conflictStatus/);
  assert.match(app, /reservations: \{ title: "Bilateral capacity reservation ledger"/);
});

test("scope proposal form enforces a future expiry and meaningful rationale", () => {
  assert.match(app, /rationale.length < 20/);
  assert.match(app, /expiresAt <= new Date()/);
  assert.match(app, /mitigationPlan.length < 20/);
});

test("coalition execution workspace exposes milestones, evidence and independent outcome verification", () => {
  for (const route of [
    "/api/coalition-execution-workspaces", "/milestones", "/evidence", "/outcomes",
    "/evaluator-authorizations", "/independent-verifications", "/api/coalition-execution-evidence/"
  ]) assert.ok(app.includes(route), "missing execution route " + route);
  assert.match(app, /execution: \{ title: "Coalition execution workspaces"/);
  assert.match(app, /evidenceSha256/);
  assert.match(app, /appointmentSnapshotSha256/);
  assert.match(app, /independentVerifications/);
  assert.match(app, /Appointment snapshot SHA-256/);
  assert.match(html, /underlying document is not uploaded or malware-scanned/);
  assert.match(html, /name="evidenceType" required/);
  assert.match(html, /name="measurementMethod" minlength="20"/);
});
