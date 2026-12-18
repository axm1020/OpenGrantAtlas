import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function rawRequest(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(3_000, () => socket.destroy(new Error("raw_request_timeout")));
    socket.on("connect", () => socket.write(payload));
    socket.on("data", chunk => { response += chunk; });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

test("HTTP API exposes health, bounded search, matching, and safe tenant-mode gating", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opengrant-http-"));
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      STORAGE_DRIVER: "json",
      OPPORTUNITIES_DATA_FILE: join(directory, "runtime", "opportunities.json")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`server_start_timeout: ${stderr}`)), 12_000);
      const inspect = () => {
        if (stdout.includes("OpenGrant Atlas listening")) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on("data", inspect);
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("exit", code => {
        clearTimeout(timeout);
        reject(new Error(`server_exited_early_${code}: ${stderr}`));
      });
      inspect();
    });

    const base = `http://127.0.0.1:${port}`;
    const malformedHttp = await rawRequest(port, "GET / HTTP/1.1\r\nInvalid Header\r\n\r\n");
    assert.ok(malformedHttp.startsWith("HTTP/1.1 400 Bad Request"));

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    assert.ok(health.headers.get("x-request-id"));
    assert.equal(health.headers.get("x-frame-options"), "DENY");
    assert.equal(health.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.match(health.headers.get("permissions-policy"), /camera=\(\)/);

    const readiness = await fetch(`${base}/api/ready`);
    assert.equal(readiness.status, 200);
    assert.equal((await readiness.json()).status, "ready");

    const listing = await fetch(`${base}/api/opportunities?limit=1&offset=0`);
    const page = await listing.json();
    assert.equal(listing.status, 200);
    assert.equal(page.data.length, 1);
    assert.ok(page.count >= 1);
    assert.equal(page.limit, 1);
    assert.equal(page.offset, 0);
    assert.equal(page.hasMore, page.count > 1);
    const secondPageResponse = await fetch(`${base}/api/opportunities?limit=1&offset=1`);
    const secondPage = await secondPageResponse.json();
    assert.equal(secondPageResponse.status, 200);
    assert.equal(secondPage.offset, 1);
    assert.equal(secondPage.data.length, 1);
    assert.equal(secondPage.hasMore, secondPage.count > 2);

    const filtered = await fetch(`${base}/api/opportunities?verification=unverified&sourceHealth=unknown&applicantType=company`);
    const filteredPage = await filtered.json();
    assert.equal(filtered.status, 200);
    assert.ok(filteredPage.count > 0);
    assert.ok(filteredPage.data.every(item => item.applicantTypes.includes("company")));
    const deadlineFiltered = await fetch(`${base}/api/opportunities?deadlineFrom=2027-01-01&deadlineTo=2027-12-31`);
    const deadlinePage = await deadlineFiltered.json();
    assert.equal(deadlineFiltered.status, 200);
    assert.ok(deadlinePage.data.every(item => item.deadline && item.deadline.slice(0, 10) >= "2027-01-01" && item.deadline.slice(0, 10) <= "2027-12-31"));
    const invalidDeadline = await fetch(`${base}/api/opportunities?deadlineFrom=2027-02-30`);
    assert.equal(invalidDeadline.status, 400);
    const sorted = await fetch(`${base}/api/opportunities?sort=name_asc`);
    const sortedPage = await sorted.json();
    assert.equal(sorted.status, 200);
    assert.deepEqual(
      sortedPage.data.map(item => item.name),
      [...sortedPage.data.map(item => item.name)].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))
    );

    const match = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        themes: ["open-source", "privacy"],
        applicantType: "company",
        openSource: true,
        licenseSpdx: "AGPL-3.0-or-later",
        evidence: [{ type: "demo", reference: "https://example.org/demo" }]
      })
    });
    assert.equal(match.status, 200);
    assert.ok(Array.isArray((await match.json()).data));


    const complianceScope = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jurisdiction: "US_FEDERAL", actor: "recipient" })
    });
    const scopePayload = await complianceScope.json();
    assert.equal(complianceScope.status, 200);
    assert.equal(scopePayload.data.scopeStatus, "scope_confirmation_required");
    assert.equal(scopePayload.data.tasks.length, 0);

    const compliance = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jurisdiction: "US_FEDERAL",
        actor: "recipient",
        context: { federalAward: true, hasSubawards: true, hasProcurement: false, awardClosing: false }
      })
    });
    const compliancePayload = await compliance.json();
    assert.equal(compliance.status, 200);
    assert.equal(compliancePayload.data.rulesetVersion, "us-federal-2cfr200-2026-09");
    assert.ok(compliancePayload.data.tasks.some(task => task.id === "us-subrecipient-monitoring" && task.applicability === "applicable"));
    assert.ok(compliancePayload.data.tasks.some(task => task.id === "us-procurement" && task.applicability === "not_applicable"));
    assert.ok(compliancePayload.data.tasks.every(task => task.humanReviewRequired));

    const ukCompliance = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jurisdiction: "UK_GOVERNMENT", actor: "grant_maker", context: { awardType: "general_grant" } })
    });
    const ukCompliancePayload = await ukCompliance.json();
    assert.equal(ukCompliance.status, 200);
    assert.equal(ukCompliancePayload.data.tasks.length, 7);
    assert.ok(ukCompliancePayload.data.tasks.every(task => task.actor === "grant_maker"));

    const ukRecipientCompliance = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jurisdiction: "UK_GOVERNMENT", actor: "recipient", context: { awardType: "general_grant" } })
    });
    const ukRecipientPayload = await ukRecipientCompliance.json();
    assert.equal(ukRecipientCompliance.status, 200);
    assert.deepEqual(ukRecipientPayload.data.tasks.map(task => task.id), ["uk-recipient-agreement"]);

    const excludedUkScheme = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jurisdiction: "UK_GOVERNMENT", actor: "grant_maker", context: { awardType: "grant_in_aid" } })
    });
    const excludedUkPayload = await excludedUkScheme.json();
    assert.equal(excludedUkScheme.status, 200);
    assert.equal(excludedUkPayload.data.scopeStatus, "outside_general_grants_minimum_requirements_scope");

    const invalidCompliance = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jurisdiction: "UNKNOWN", actor: "recipient" })
    });
    assert.equal(invalidCompliance.status, 422);

    const wrongComplianceType = await fetch(`${base}/api/compliance/assess`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}"
    });
    assert.equal(wrongComplianceType.status, 415);

    const reviewQueue = await fetch(`${base}/api/source-reviews`);
    assert.equal(reviewQueue.status, 503);
    assert.equal((await reviewQueue.json()).error, "source_review_storage_not_configured");
    const reviewHistory = await fetch(`${base}/api/source-reviews/sample/history`);
    assert.equal(reviewHistory.status, 503);
    assert.equal((await reviewHistory.json()).error, "source_review_storage_not_configured");
    const reviewSnapshot = await fetch(`${base}/api/source-reviews/sample/snapshots/123e4567-e89b-42d3-a456-426614174000`);
    assert.equal(reviewSnapshot.status, 503);
    assert.equal((await reviewSnapshot.json()).error, "source_review_storage_not_configured");
    const reviewSummary = await fetch(`${base}/api/source-reviews/summary`);
    assert.equal(reviewSummary.status, 503);
    assert.equal((await reviewSummary.json()).error, "source_review_storage_not_configured");
    const reviewDecision = await fetch(`${base}/api/source-reviews/sample/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "reviewed", notes: "Reviewed official source." })
    });
    assert.equal(reviewDecision.status, 503);
    const signalReviewQueue = await fetch(`${base}/api/signal-review-queue`);
    assert.equal(signalReviewQueue.status, 503);
    assert.equal((await signalReviewQueue.json()).error, "source_review_storage_not_configured");
    const signalHistory = await fetch(`${base}/api/signal-candidates/123e4567-e89b-42d3-a456-426614174000/history`);
    assert.equal(signalHistory.status, 503);
    assert.equal((await signalHistory.json()).error, "source_review_storage_not_configured");
    const signalReviewDecision = await fetch(`${base}/api/signal-candidates/123e4567-e89b-42d3-a456-426614174000/review`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "123e4567-e89b-42d3-a456-426614174001" },
      body: JSON.stringify({ decision: "verified", normalizedValue: { date: "2027-06-30" }, note: "Reviewed official date." })
    });
    assert.equal(signalReviewDecision.status, 503);
    const publicSignals = await fetch(`${base}/api/opportunities/nlnet-open-call-2027-01/signals`);
    assert.equal(publicSignals.status, 503);
    assert.equal((await publicSignals.json()).error, "signal_storage_not_configured");

    const tenant = await fetch(`${base}/api/projects`);
    assert.equal(tenant.status, 503);
    const needConsents = await fetch(`${base}/api/needs/123e4567-e89b-42d3-a456-426614174000/sharing-consents`);
    assert.equal(needConsents.status, 503);
    assert.equal((await needConsents.json()).error, "tenant_storage_not_configured");
    const incomingInvitations = await fetch(`${base}/api/consortium-invitations`);
    assert.equal(incomingInvitations.status, 503);
    assert.equal((await incomingInvitations.json()).error, "tenant_storage_not_configured");
    const sharedNeeds = await fetch(`${base}/api/shared-needs`);
    assert.equal(sharedNeeds.status, 503);
    assert.equal((await sharedNeeds.json()).error, "tenant_storage_not_configured");
    const networkInsights = await fetch(`${base}/api/network/insights`);
    assert.equal(networkInsights.status, 503);
    assert.equal((await networkInsights.json()).error, "tenant_storage_not_configured");
    const outgoingInvitations = await fetch(`${base}/api/needs/123e4567-e89b-42d3-a456-426614174000/consortium-invitations`);
    assert.equal(outgoingInvitations.status, 503);
    assert.equal((await outgoingInvitations.json()).error, "tenant_storage_not_configured");
    const acceptInvitation = await fetch(`${base}/api/consortium-invitations/123e4567-e89b-42d3-a456-426614174002/accept`, {
      method: "POST",
      headers: { "idempotency-key": "123e4567-e89b-42d3-a456-426614174003" }
    });
    assert.equal(acceptInvitation.status, 503);
    const revokeConsent = await fetch(`${base}/api/needs/123e4567-e89b-42d3-a456-426614174000/sharing-consents/public/revoke`, {
      method: "POST",
      headers: { "idempotency-key": "123e4567-e89b-42d3-a456-426614174001" }
    });
    assert.equal(revokeConsent.status, 503);

    const audit = await fetch(`${base}/api/audit`);
    assert.equal(audit.status, 503);
    assert.equal((await audit.json()).error, "tenant_storage_not_configured");

    const badJson = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid"
    });
    assert.equal(badJson.status, 400);

    const homepage = await fetch(base);
    assert.equal(homepage.status, 200);
    assert.match(await homepage.text(), /OpenGrant Atlas/);

    const missingPage = await fetch(`${base}/not-a-real-asset.js`);
    assert.equal(missingPage.status, 404);

    const malformedPath = await fetch(`${base}/api/opportunities/%E0%A4%A`);
    assert.equal(malformedPath.status, 400);

    const wrongContentType = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}"
    });
    assert.equal(wrongContentType.status, 415);

    const oversized = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description: "x".repeat(40_000) })
    });
    assert.equal(oversized.status, 413);

    const malformedUtf8 = await fetch(`${base}/api/match`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0x7b, 0x22, 0x76, 0x61, 0x6c, 0x75, 0x65, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])
    });
    assert.equal(malformedUtf8.status, 400);

    let rateLimitObserved = false;
    for (let attempt = 0; attempt < 70; attempt += 1) {
      const response = await fetch(`${base}/api/health`);
      if (response.status === 429) {
        rateLimitObserved = true;
        const retryAfter = Number(response.headers.get("retry-after"));
        assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
        break;
      }
    }
    assert.equal(rateLimitObserved, true, "the per-IP request budget must be enforced");
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2_000);
    });
    await rm(directory, { recursive: true, force: true });
  }
});
