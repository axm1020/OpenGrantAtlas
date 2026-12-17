import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpportunityStore } from "../src/store.js";

async function withStore(run) {
  const directory = await mkdtemp(join(tmpdir(), "opengrant-store-"));
  const store = new OpportunityStore(join(directory, "nested", "opportunities.json"));
  try {
    await store.init();
    await run(store, join(directory, "nested", "opportunities.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("initializes a missing store and persists valid JSON", async () => {
  await withStore(async (store, file) => {
    assert.deepEqual(await store.list(), []);
    await store.upsert({ id: "one", name: "First" });
    const disk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(disk[0].name, "First");
    assert.ok(disk[0].createdAt);
    assert.ok(disk[0].updatedAt);
  });
});

test("serializes concurrent upserts without losing records", async () => {
  await withStore(async store => {
    await Promise.all(Array.from({ length: 40 }, (_, index) =>
      store.upsert({ id: String(index), name: `Opportunity ${index}` })
    ));
    const items = await store.list();
    assert.equal(items.length, 40);
    assert.equal(new Set(items.map(item => item.id)).size, 40);
  });
});

test("updates an existing record and removes records deterministically", async () => {
  await withStore(async store => {
    await store.upsert({ id: "one", name: "Original" });
    const original = await store.get("one");
    await store.upsert({ id: "one", name: "Updated" });
    const updated = await store.get("one");
    assert.equal(updated.name, "Updated");
    assert.equal(updated.createdAt, original.createdAt);
    assert.equal(await store.remove("one"), true);
    assert.equal(await store.remove("one"), false);
    assert.equal(await store.get("one"), null);
  });
});

test("fails closed when the persisted document is not an array", async () => {
  await withStore(async (store, file) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify({ unexpected: true }));
    await assert.rejects(() => store.list(), /corrupt/);
  });
});
