import test from "node:test";
import assert from "node:assert/strict";
import { PostgresStore, createPostgresPool } from "../src/postgres-store.js";

function fakePool({ role = "editor", failOperation = false } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT role FROM organization_memberships")) {
        return { rows: role ? [{ role }] : [] };
      }
      if (sql.startsWith("INSERT INTO projects")) {
        if (failOperation) throw new Error("simulated_write_failure");
        return { rows: [{ id: "project-1", name: values[2] }] };
      }
      if (sql === "COMMIT" || sql === "ROLLBACK" || sql === "BEGIN") return { rows: [] };
      if (sql.startsWith("SELECT set_config")) return { rows: [] };
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return {
    calls,
    async connect() { return client; },
    async query(sql, values) { calls.push({ sql, values }); return { rows: [] }; },
    async end() {}
  };
}

const org = "123e4567-e89b-42d3-a456-426614174000";

test("requires explicit database configuration", () => {
  assert.throws(() => createPostgresPool({}), /DATABASE_URL/);
});

test("rejects unverified or malformed tenant context before acquiring a connection", async () => {
  const pool = fakePool();
  const store = new PostgresStore(pool);
  await assert.rejects(() => store.listProjects("", org), /verified principal/);
  await assert.rejects(() => store.listProjects("principal-1", "not-a-uuid"), /UUID/);
  assert.equal(pool.calls.length, 0);
});

test("sets tenant identity transaction-locally and commits authorized writes", async () => {
  const pool = fakePool({ role: "editor" });
  const store = new PostgresStore(pool);
  const created = await store.createProject("principal-1", org, { name: "Privacy Engine" });
  assert.equal(created.id, "project-1");
  assert.ok(pool.calls.some(call => call.sql === "BEGIN"));
  assert.ok(pool.calls.some(call => call.sql.startsWith("SELECT set_config") &&
    call.values[0] === "principal-1" && call.values[1] === org));
  assert.ok(pool.calls.some(call => call.sql === "COMMIT"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("denies viewer writes and rolls back before releasing the connection", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  await assert.rejects(
    () => store.createProject("principal-1", org, { name: "Blocked" }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO projects")), false);
});

test("rolls back failed operations and always releases the client", async () => {
  const pool = fakePool({ role: "editor", failOperation: true });
  const store = new PostgresStore(pool);
  await assert.rejects(() => store.createProject("principal-1", org, { name: "Failure" }), /simulated_write_failure/);
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("records match runs through the write capability, not viewer read access", async () => {
  const pool = fakePool({ role: "viewer" });
  const store = new PostgresStore(pool);
  await assert.rejects(
    () => store.recordMatchRun("principal-1", org, "project-1", {
      algorithmVersion: "v1",
      inputFingerprint: "a".repeat(64),
      results: []
    }),
    error => error.code === "ORGANIZATION_ACCESS_DENIED"
  );
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO match_runs")), false);
});
