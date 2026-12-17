import test from "node:test";
import assert from "node:assert/strict";
import { queryOpportunities } from "../src/query.js";

const items = [
  { id: "a", name: "Privacy Infrastructure", funder: "North", themes: ["privacy"], status: "open" },
  { id: "b", name: "Developer Tools", funder: "South", themes: ["opensource"], status: "closed" },
  { id: "c", name: "Privacy Research", funder: "West", themes: ["research"], status: "open" }
];

test("filters by query and status before paginating", () => {
  const result = queryOpportunities(items, new URLSearchParams("q=PRIVACY&status=open&limit=1&offset=1"));
  assert.deepEqual(result.data.map(x => x.id), ["c"]);
  assert.equal(result.count, 2);
  assert.equal(result.hasMore, false);
});

test("clamps limit and offset to safe bounds", () => {
  const result = queryOpportunities(items, new URLSearchParams("limit=999&offset=-9"));
  assert.equal(result.limit, 100);
  assert.equal(result.offset, 0);
  assert.equal(result.data.length, 3);
});

test("rejects malformed integer parameters instead of partially parsing them", () => {
  const result = queryOpportunities(items, new URLSearchParams("limit=2abc&offset=1.5"));
  assert.equal(result.limit, 25);
  assert.equal(result.offset, 0);
});

test("bounds user-controlled search and status strings", () => {
  const result = queryOpportunities(items, new URLSearchParams("q=" + "x".repeat(500) + "&status=" + "open".repeat(100)));
  assert.equal(result.count, 0);
});

test("returns stable empty-page metadata beyond the result set", () => {
  const result = queryOpportunities(items, new URLSearchParams("limit=2&offset=10"));
  assert.deepEqual(result.data, []);
  assert.equal(result.count, 3);
  assert.equal(result.hasMore, false);
});
