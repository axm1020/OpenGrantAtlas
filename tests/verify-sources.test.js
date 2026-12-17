import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { isPublicIpv4, validateSourceUrl, resolvePublicIpv4, fetchOfficialSource, verifyDueSources } from "../src/verify-sources.js";

test("rejects private, loopback, link-local, reserved and multicast IPv4 ranges", () => {
  for (const address of [
    "0.0.0.0","10.0.0.1","100.64.0.1","127.0.0.1","169.254.1.1",
    "172.16.0.1","192.0.2.1","192.168.1.1","198.18.0.1",
    "198.51.100.1","203.0.113.1","224.0.0.1","255.255.255.255"
  ]) assert.equal(isPublicIpv4(address), false, address);
  assert.equal(isPublicIpv4("1.1.1.1"), true);
  assert.equal(isPublicIpv4("8.8.8.8"), true);
});

test("accepts only HTTPS hostnames on the default port", () => {
  assert.equal(validateSourceUrl("https://funding.example.org/path#section").href,
    "https://funding.example.org/path");
  for (const url of [
    "http://example.org",
    "https://127.0.0.1",
    "https://localhost",
    "https://metadata.google.internal",
    "https://example.org:8443",
    "https://user:pass@example.org",
    "https://service.internal"
  ]) assert.throws(() => validateSourceUrl(url));
});

test("rejects mixed public and private DNS answers to prevent rebinding paths", async () => {
  await assert.rejects(() => resolvePublicIpv4("funding.example.org", async () => [
    { address: "1.1.1.1", family: 4 },
    { address: "10.0.0.1", family: 4 }
  ]), /non_public_address/);
  assert.equal(await resolvePublicIpv4("funding.example.org", async () => [
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "1.1.1.1", family: 4 }
  ]), "1.1.1.1");
});

test("blocks redirects to a different hostname", async () => {
  await assert.rejects(() => fetchOfficialSource("https://funding.example.org/path", {
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    request: async () => ({
      status: 302,
      headers: { location: "https://169.254.169.254/latest/meta-data" },
      body: Buffer.from("")
    })
  }), /source_url_not_allowed/);
});


test("unsupported source content expires prior factual verification", async () => {
  const body = Buffer.from("%PDF-1.7");
  const contentHash = createHash("sha256").update(body).digest("hex");
  let updateParams;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("SELECT content_hash")) return { rows: [{ content_hash: contentHash }] };
      if (sql.includes("UPDATE opportunities")) { updateParams = params; return { rows: [] }; }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-1", source_url: "https://funding.example.org" }] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async () => ({
      status: 200,
      contentType: "application/pdf",
      body,
      finalUrl: "https://funding.example.org",
      reachable: true,
      unsupportedContent: true,
      headers: {}
    })
  });
  assert.equal(result.checked, 1);
  assert.equal(result.results[0].reachable, true);
  assert.equal(updateParams[1], "unsupported_content");
  assert.equal(updateParams[3], false);
  assert.equal(updateParams[4], true);
});
