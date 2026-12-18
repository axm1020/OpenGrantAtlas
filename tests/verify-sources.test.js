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
      if (sql.includes("INSERT INTO opportunity_snapshots")) return { rows: [{ id: "snapshot-unsupported" }] };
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


test("accepts a conditional 304 response as reachable and unchanged", async () => {
  let receivedValidators;
  const result = await fetchOfficialSource("https://funding.example.org/path", {
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    validators: { etag: '"catalogue-v3"', lastModified: "Wed, 17 Dec 2026 10:00:00 GMT" },
    request: async (_url, _address, validators) => {
      receivedValidators = validators;
      return { status: 304, headers: { etag: '"catalogue-v3"' }, body: Buffer.from("") };
    }
  });
  assert.equal(receivedValidators.etag, '"catalogue-v3"');
  assert.equal(receivedValidators.lastModified, "Wed, 17 Dec 2026 10:00:00 GMT");
  assert.equal(result.status, 304);
  assert.equal(result.reachable, true);
  assert.equal(result.unchanged, true);
  assert.equal(result.unsupportedContent, false);
});

test("reuses prior immutable snapshot on 304 without creating duplicate snapshot", async () => {
  const prior = {
    content_hash: "a".repeat(64),
    extracted_content: { requestedUrl: "https://funding.example.org", etag: '"v1"', lastModified: "Wed, 17 Dec 2026 10:00:00 GMT" }
  };
  let passedValidators;
  let insertedSnapshot = false;
  let updateParams;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE opportunities")) { updateParams = params; return { rows: [] }; }
      if (sql.includes("INSERT INTO opportunity_snapshots")) { insertedSnapshot = true; return { rows: [{ id: "snapshot-304" }] }; }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-304", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [prior] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async (_url, options) => {
      passedValidators = options.validators;
      return { status: 304, contentType: "", body: Buffer.from(""), finalUrl: "https://funding.example.org",
        reachable: true, unchanged: true, unsupportedContent: false, headers: { etag: '"v1"' } };
    }
  });
  assert.deepEqual(passedValidators, { etag: '"v1"', lastModified: "Wed, 17 Dec 2026 10:00:00 GMT" });
  assert.equal(result.results[0].unchanged, true);
  assert.equal(result.results[0].sourceChanged, false);
  assert.equal(updateParams[1], "reachable");
  assert.equal(updateParams[2], 304);
  assert.equal(updateParams[3], false);
  assert.equal(updateParams[4], false);
  assert.equal(insertedSnapshot, false);
});


test("same-host redirects do not reuse validators for a different resource", async () => {
  const seen = [];
  const result = await fetchOfficialSource("https://funding.example.org/old", {
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    validators: { etag: '"old-resource"' },
    request: async (url, _address, validators) => {
      seen.push({ path: url.pathname, validators });
      if (url.pathname === "/old") {
        return { status: 302, headers: { location: "/new" }, body: Buffer.from("") };
      }
      return { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html>ok</html>") };
    }
  });
  assert.equal(result.reachable, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].validators.etag, '"old-resource"');
  assert.deepEqual(seen[1].validators, {});
});


test("does not reuse validators after an opportunity source URL changes", async () => {
  let passedValidators;
  const client = {
    async query(sql) {
      if (sql.includes("INSERT INTO opportunity_snapshots")) return { rows: [{ id: "snapshot-url-change" }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-changed", source_url: "https://new-funder.example.org/programme" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [{
        content_hash: "b".repeat(64),
        source_url: "https://old-funder.example.org/programme",
        extracted_content: { requestedUrl: "https://old-funder.example.org/programme", etag: '"old-etag"' }
      }] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  await verifyDueSources(pool, {
    fetcher: async (_url, options) => {
      passedValidators = options.validators;
      return { status: 200, contentType: "text/html", body: Buffer.from("new"), finalUrl: "https://new-funder.example.org/programme",
        reachable: true, unsupportedContent: false, headers: {} };
    }
  });
  assert.deepEqual(passedValidators, {});
});


test("classifies transient source network failures as unreachable, not policy blocked", async () => {
  let updateParams;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE opportunities")) { updateParams = params; return { rows: [] }; }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-network", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async () => { throw Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" }); }
  });
  assert.equal(updateParams[1], "unreachable");
  assert.equal(result.results[0].failureClass, "unreachable");
  assert.equal(result.results[0].reachable, false);
});

test("classifies rejected private-address destinations as blocked", async () => {
  let updateParams;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE opportunities")) { updateParams = params; return { rows: [] }; }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-private", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async () => { throw new Error("source_host_resolves_to_non_public_address"); }
  });
  assert.equal(updateParams[1], "blocked");
  assert.equal(result.results[0].failureClass, "blocked");
});


test("stores bounded evidence-first extraction candidates in immutable source snapshots", async () => {
  let storedSnapshot;
  let opportunityUpdate;
  const storedCandidates = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE opportunities")) { opportunityUpdate = params; return { rows: [] }; }
      if (sql.includes("INSERT INTO opportunity_signal_candidates")) { storedCandidates.push(params); return { rows: [] }; }
      if (sql.includes("INSERT INTO opportunity_snapshots")) {
        storedSnapshot = JSON.parse(params[3]);
        return { rows: [{ id: "snapshot-1" }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-extract", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async () => ({
      status: 200,
      contentType: "text/html",
      body: Buffer.from("<p>Applications close 2027-04-30. Grant funding up to €50,000.</p>"),
      finalUrl: "https://funding.example.org",
      reachable: true,
      unsupportedContent: false,
      headers: {}
    })
  });
  assert.equal(result.checked, 1);
  assert.equal(storedSnapshot.candidateExtraction.schemaVersion, "source-candidates-v1");
  assert.ok(storedSnapshot.candidateExtraction.candidates.some(item =>
    item.field === "deadline_date" && item.candidateValue === "2027-04-30"
  ));
  assert.ok(storedSnapshot.candidateExtraction.candidates.some(item =>
    item.field === "funding_amount" && item.candidateValue.includes("€50,000")
  ));
  assert.ok(storedSnapshot.candidateExtraction.candidates.every(item => item.requiresHumanReview === true));
  assert.equal(storedCandidates.length, storedSnapshot.candidateExtraction.candidates.length);
  assert.ok(storedCandidates.some(params => params[1] === "snapshot-1" && params[2] === "deadline_date"));
  assert.ok(storedCandidates.some(params => params[1] === "snapshot-1" && params[2] === "funding_amount"));
  assert.equal(storedCandidates.every(params => params[7] === createHash("sha256").update(Buffer.from("<p>Applications close 2027-04-30. Grant funding up to €50,000.</p>")).digest("hex")), true);
  assert.equal(opportunityUpdate[3], false, "candidate extraction must not mark the source changed by itself");
  assert.equal(opportunityUpdate[4], false, "candidate extraction must not expire or promote factual verification");
});


test("does not extract programme facts from unreachable HTTP error responses", async () => {
  let storedSnapshot;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("INSERT INTO opportunity_snapshots")) {
        storedSnapshot = JSON.parse(params[3]);
        return { rows: [{ id: "snapshot-1" }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-error-page", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  await verifyDueSources(pool, {
    fetcher: async () => ({
      status: 503,
      contentType: "text/html",
      body: Buffer.from("<p>Applications close 2027-04-30.</p>"),
      finalUrl: "https://funding.example.org",
      reachable: false,
      unsupportedContent: false,
      headers: {}
    })
  });
  assert.equal(storedSnapshot.candidateExtraction.skippedReason, "source_not_reachable");
  assert.equal(storedSnapshot.candidateExtraction.candidateCount, 0);
  assert.deepEqual(storedSnapshot.candidateExtraction.candidates, []);
});


test("keeps a successful source check healthy when advisory extraction cannot decode its content", async () => {
  let storedSnapshot;
  let opportunityUpdate;
  const client = {
    async query(sql, params = []) {
      if (sql.includes("UPDATE opportunities")) { opportunityUpdate = params; return { rows: [] }; }
      if (sql.includes("INSERT INTO opportunity_snapshots")) {
        storedSnapshot = JSON.parse(params[3]);
        return { rows: [{ id: "snapshot-invalid-encoding" }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-invalid-encoding", source_url: "https://funding.example.org" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  await verifyDueSources(pool, {
    fetcher: async () => ({
      status: 200,
      contentType: "text/html",
      body: Buffer.alloc(1_000_000, 0xff),
      finalUrl: "https://funding.example.org",
      reachable: true,
      unsupportedContent: false,
      headers: {}
    })
  });
  assert.equal(opportunityUpdate[1], "reachable");
  assert.equal(storedSnapshot.candidateExtraction.skippedReason, "extraction_failed");
  assert.equal(storedSnapshot.candidateExtraction.candidateCount, 0);
});


test("discards an out-of-order source response after a newer immutable snapshot has committed", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("snapshot.captured_at")) {
        return { rows: [{ last_source_check_at: null, captured_at: new Date(Date.now() + 60_000).toISOString() }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) {
        return { rows: [{ id: "opp-stale-check", source_url: "https://funding.example.org" }] };
      }
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return client; }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async () => ({
      status: 200,
      contentType: "text/html",
      body: Buffer.from("<html><p>Applications close 2027-06-30.</p></html>"),
      finalUrl: "https://funding.example.org",
      reachable: true,
      unchanged: false,
      unsupportedContent: false,
      headers: {}
    })
  });
  assert.equal(result.checked, 1);
  assert.equal(result.results[0].skipped, true);
  assert.equal(result.results[0].reason, "superseded_source_check");
  assert.ok(calls.some(call => call.sql.includes("pg_advisory_xact_lock")
    && call.params.includes("opportunity-source-refresh:opp-stale-check")));
  assert.equal(calls.some(call => call.sql.includes("INSERT INTO opportunity_snapshots")), false);
  assert.equal(calls.some(call => call.sql.includes("UPDATE opportunities")), false);
});
