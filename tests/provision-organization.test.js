import test from "node:test";
import assert from "node:assert/strict";
import { parseProvisioningArgs, provisionOrganization } from "../src/provision-organization.js";

test("requires explicit organization identity and owner subject", () => {
  assert.throws(() => parseProvisioningArgs([]), /Organization name/);
  assert.throws(() => parseProvisioningArgs(["--name","Team","--slug","x","--owner-sub","sub"]), /Slug/);
  assert.throws(() => parseProvisioningArgs(["--name","Team","--slug","team","--owner-sub",""]), /Missing value/);
  assert.throws(() => parseProvisioningArgs(["--name","Team","--slug","team","--owner-sub","sub","--unexpected","x"]), /Unknown/);
  assert.deepEqual(parseProvisioningArgs([
    "--name","Research Team","--slug","Research-Team","--owner-sub","issuer|user-123"
  ]), {
    name:"Research Team",
    slug:"research-team",
    ownerSubject:"issuer|user-123"
  });
});

test("creates organization and owner membership atomically", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({sql,values});
      if (sql.startsWith("INSERT INTO organizations")) {
        return { rows: [{ id:"org-1",name:values[0],slug:values[1] }] };
      }
      return { rows: [] };
    },
    release() { calls.push({sql:"RELEASE",values:[]}); }
  };
  const pool = { async connect() { return client; } };
  const created = await provisionOrganization(pool,{
    name:"Research Team",slug:"research-team",ownerSubject:"issuer|user-123"
  });
  assert.equal(created.id,"org-1");
  assert.ok(calls.some(x=>x.sql==="BEGIN"));
  assert.ok(calls.some(x=>x.sql.startsWith("INSERT INTO organization_memberships") &&
    x.values[1]==="issuer|user-123"));
  assert.ok(calls.some(x=>x.sql==="COMMIT"));
  assert.equal(calls.at(-1).sql,"RELEASE");
});

test("rolls back organization creation when owner provisioning fails", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.startsWith("INSERT INTO organization_memberships")) throw new Error("membership_failed");
      if (sql.startsWith("INSERT INTO organizations")) return {rows:[{id:"org-2",name:"Team",slug:"team"}]};
      return {rows:[]};
    },
    release() { calls.push("RELEASE"); }
  };
  await assert.rejects(() => provisionOrganization({async connect(){return client;}},{
    name:"Team",slug:"team",ownerSubject:"sub-1"
  }),/membership_failed/);
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(calls.at(-1),"RELEASE");
});
