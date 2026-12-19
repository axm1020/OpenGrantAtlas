import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerProfile } from "../src/api/domains/partners/profile-handlers.js";

const organizationId = "123e4567-e89b-42d3-a456-426614174000";
const requestId = "partner-profile-request-1";
const principal = { subject: "partner-owner" };
const validProfile = {
  publicName: "  Global Water Lab  ", legalName: " Global Water Laboratory ",
  websiteUrl: "https://water.example", sectors: [" Water ", "Infrastructure"],
  geographies: ["gb", "TR"], capabilities: [" Field engineering "],
  networkVisibility: "discoverable",
  evidence: [{ title: "Annual report", sourceUrl: "https://water.example/report",
    contentHash: "a".repeat(64), sourceType: "official" }]
};
function response() {
  return { statusCode: null, body: null, writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(value) { this.body = JSON.parse(value); } };
}
function context({ method = "GET", path = "/api/partner-profile", headers = {}, body = validProfile, store = {} } = {}) {
  const postgresStore = {
    async getPartnerProfile(...args) { return { organizationId: args[1], publicName: "Existing partner" }; },
    async upsertPartnerProfile(...args) { return { organizationId: args[1], profile: args[2], requestId: args[3] }; },
    ...store
  };
  return { req: { method, headers: { "content-type": "application/json", ...headers } },
    res: response(), url: new URL(path, "http://localhost"), requestId, postgresStore,
    principal, organizationId,
    async readJson(_req, limit) { assert.equal(limit, 16_384); return body; } };
}

test("partner profile GET is scoped to the authenticated organization", async () => {
  let received;
  const c = context({ store: { async getPartnerProfile(...args) { received = args; return { publicName: "Existing partner" }; } } });
  assert.equal(await handlePartnerProfile(c), true);
  assert.deepEqual(received, [principal.subject, organizationId]);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: { publicName: "Existing partner" }, requestId });
});

test("partner profile PUT normalizes profile fields and preserves evidence", async () => {
  let received;
  const c = context({ method: "PUT", store: { async upsertPartnerProfile(...args) { received = args; return { saved: true }; } } });
  assert.equal(await handlePartnerProfile(c), true);
  assert.equal(c.res.statusCode, 200);
  assert.equal(received[0], principal.subject);
  assert.equal(received[1], organizationId);
  assert.deepEqual(received[2], {
    publicName: "Global Water Lab", legalName: "Global Water Laboratory", websiteUrl: "https://water.example",
    sectors: ["Water", "Infrastructure"], geographies: ["GB", "TR"],
    capabilities: ["Field engineering"], networkVisibility: "discoverable", evidence: validProfile.evidence
  });
  assert.equal(received[3], requestId);
  assert.deepEqual(c.res.body, { data: { saved: true }, requestId });
});

test("partner profile PUT requires JSON and validates bounded fields", async () => {
  const noJson = context({ method: "PUT", headers: { "content-type": "text/plain" } });
  await handlePartnerProfile(noJson);
  assert.equal(noJson.res.statusCode, 415);
  for (const body of [
    { ...validProfile, publicName: " " },
    { ...validProfile, sectors: ["Water", " water "] },
    { ...validProfile, geographies: [" "] },
    { ...validProfile, networkVisibility: "public" },
    { ...validProfile, evidence: [{ ...validProfile.evidence[0], sourceUrl: "http://water.example/report" }] },
    { ...validProfile, evidence: [{ ...validProfile.evidence[0], contentHash: "bad" }] }
  ]) {
    const c = context({ method: "PUT", body });
    await handlePartnerProfile(c);
    assert.equal(c.res.statusCode, 422);
    assert.equal(c.res.body.error, "invalid_partner_profile");
  }
});

test("partner verification history uses bounded pagination in the profile handler", async () => {
  let received;
  const c = context({
    path: "/api/partner-profile/verification-history?limit=500&offset=-10",
    store: {
      async listPartnerProfileVerificationHistory(...args) {
        received = args;
        return [{ decision: "verified" }];
      }
    }
  });
  c.queryInteger = (value, fallback, min, max) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
  };
  assert.equal(await handlePartnerProfile(c), true);
  assert.deepEqual(received, [principal.subject, organizationId, { limit: 100, offset: 0 }]);
  assert.equal(c.res.statusCode, 200);
  assert.deepEqual(c.res.body, { data: [{ decision: "verified" }], requestId });
});

test("partner verification history ignores unsupported methods and unrelated paths", async () => {
  const unsupported = context({ method: "POST", path: "/api/partner-profile/verification-history" });
  unsupported.queryInteger = Number;
  assert.equal(await handlePartnerProfile(unsupported), false);
  assert.equal(unsupported.res.statusCode, null);
});

test("partner profile handler ignores unrelated routes and unsupported methods", async () => {
  assert.equal(await handlePartnerProfile(context({ path: "/api/partner-capacity" })), false);
  assert.equal(await handlePartnerProfile(context({ method: "POST" })), false);
});
