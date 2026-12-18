import test from "node:test";
import assert from "node:assert/strict";
import { verifyDueSources } from "../src/verify-sources.js";

test("queues a changed official source for human review without promoting factual verification", async () => {
  let updateSql = "";
  let updateParams;
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-drift", source_url: "https://funding.example.org/call" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [{
        content_hash: "a".repeat(64),
        extracted_content: { requestedUrl: "https://funding.example.org/call" }
      }] };
      return { rows: [] };
    },
    async connect() {
      return {
        async query(sql, params = []) {
          if (sql.includes("UPDATE opportunities")) { updateSql = sql; updateParams = params; }
          if (sql.includes("INSERT INTO opportunity_snapshots")) return { rows: [{ id: "snapshot-drift" }] };
          return { rows: [] };
        },
        release() {}
      };
    }
  };
  const result = await verifyDueSources(pool, {
    fetcher: async sourceUrl => ({
      status: 200, contentType: "text/html", body: Buffer.from("<html>updated call</html>"),
      finalUrl: sourceUrl, reachable: true, unsupportedContent: false, headers: {}
    })
  });
  assert.equal(result.results[0].sourceChanged, true);
  assert.match(updateSql, /source_review_status = CASE/);
  assert.match(updateSql, /source_review_reason = CASE/);
  assert.equal(updateParams[3], true);
  assert.equal(updateParams[4], false);
});

test("queues unsupported content for human review and expires factual verification", async () => {
  let updateSql = "";
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-pdf", source_url: "https://funding.example.org/report" }] };
      if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
      return { rows: [] };
    },
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("UPDATE opportunities")) updateSql = sql;
          if (sql.includes("INSERT INTO opportunity_snapshots")) return { rows: [{ id: "snapshot-pdf" }] };
          return { rows: [] };
        },
        release() {}
      };
    }
  };
  await verifyDueSources(pool, {
    fetcher: async sourceUrl => ({
      status: 200, contentType: "application/pdf", body: Buffer.from("%PDF"),
      finalUrl: sourceUrl, reachable: true, unsupportedContent: true, headers: {}
    })
  });
  assert.match(updateSql, /'unsupported_content'/);
  assert.match(updateSql, /source_review_status = CASE/);
});

test("queues transient and policy source failures with distinct review reasons", async () => {
  for (const [error, reason] of [
    [new Error("connect ECONNRESET"), "source_unreachable"],
    [new Error("source_host_resolves_to_non_public_address"), "source_blocked"]
  ]) {
    let updateSql = "";
    let params;
    const client = {
      async query(sql, values = []) {
        if (sql.includes("UPDATE opportunities")) { updateSql = sql; params = values; }
        return { rows: [] };
      },
      release() {}
    };
    const pool = {
      async query(sql) {
        if (sql.includes("SELECT id, source_url")) return { rows: [{ id: "opp-fail", source_url: "https://funding.example.org" }] };
        if (sql.includes("SELECT content_hash, source_url, extracted_content")) return { rows: [] };
        return { rows: [] };
      },
      async connect() { return client; }
    };
    await verifyDueSources(pool, { fetcher: async () => { throw error; } });
    assert.match(updateSql, /source_review_status = 'pending'/);
    assert.match(updateSql, new RegExp(reason));
    assert.equal(params[1], reason === "source_blocked" ? "blocked" : "unreachable");
  }
});
