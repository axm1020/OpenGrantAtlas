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


test("filters by verification, source health, and applicant type before pagination", () => {
  const enriched = [
    { ...items[0], verificationStatus: "verified", sourceHealthStatus: "reachable", applicantTypes: ["company"] },
    { ...items[1], verificationStatus: "unverified", sourceHealthStatus: "unknown", applicantTypes: ["individual"] },
    { ...items[2], verificationStatus: "verified", sourceHealthStatus: "unreachable", applicantTypes: ["company", "nonprofit"] }
  ];
  const result = queryOpportunities(enriched, new URLSearchParams(
    "verification=verified&sourceHealth=reachable&applicantType=company&limit=1"
  ));
  assert.deepEqual(result.data.map(item => item.id), ["a"]);
  assert.equal(result.count, 1);
  assert.equal(result.hasMore, false);
});

test("defaults missing source metadata safely and bounds new filter values", () => {
  const result = queryOpportunities(
    [{ id: "legacy", name: "Legacy", status: "open" }],
    new URLSearchParams("verification=unverified&sourceHealth=unknown&applicantType=" + "x".repeat(200))
  );
  assert.equal(result.count, 0);
});


test("supports deterministic deadline, update, and name sorting", () => {
  const records = [
    { id: "c", name: "Zeta", status: "open", deadline: "2027-03-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
    { id: "a", name: "Alpha", status: "open", deadline: "2027-01-01T00:00:00Z", updatedAt: "2026-12-03T00:00:00Z" },
    { id: "b", name: "Beta", status: "open", deadline: null, updatedAt: "2026-12-02T00:00:00Z" }
  ];
  assert.deepEqual(queryOpportunities(records, new URLSearchParams("sort=deadline_asc")).data.map(x => x.id), ["a", "c", "b"]);
  assert.deepEqual(queryOpportunities(records, new URLSearchParams("sort=deadline_desc")).data.map(x => x.id), ["c", "a", "b"]);
  assert.deepEqual(queryOpportunities(records, new URLSearchParams("sort=updated_desc")).data.map(x => x.id), ["a", "b", "c"]);
  assert.deepEqual(queryOpportunities(records, new URLSearchParams("sort=name_asc")).data.map(x => x.id), ["a", "b", "c"]);
});

test("falls back to the safe default for unsupported sort expressions", () => {
  const records = [
    { id: "b", name: "B", deadline: "2027-02-01" },
    { id: "a", name: "A", deadline: "2027-01-01" }
  ];
  const result = queryOpportunities(records, new URLSearchParams("sort=created_by_sql"));
  assert.equal(result.sort, "deadline_asc");
  assert.deepEqual(result.data.map(x => x.id), ["a", "b"]);
});


test("filters opportunities by inclusive deadline date boundaries", () => {
  const records = [
    { id: "before", deadline: "2027-01-09T23:59:59.000Z" },
    { id: "start", deadline: "2027-01-10T00:00:00.000Z" },
    { id: "end", deadline: "2027-01-20T23:59:59.000Z" },
    { id: "after", deadline: "2027-01-21T00:00:00.000Z" },
    { id: "unscheduled", deadline: null }
  ];
  const result = queryOpportunities(records, new URLSearchParams("deadlineFrom=2027-01-10&deadlineTo=2027-01-20"));
  assert.deepEqual(result.data.map(item => item.id), ["start", "end"]);
});

test("rejects malformed, impossible, and reversed deadline filters", () => {
  assert.throws(() => queryOpportunities(items, new URLSearchParams("deadlineFrom=2027-02-30")), /valid YYYY-MM-DD/);
  assert.throws(() => queryOpportunities(items, new URLSearchParams("deadlineTo=2027/02/01")), /valid YYYY-MM-DD/);
  assert.throws(() => queryOpportunities(items, new URLSearchParams("deadlineFrom=2027-03-01&deadlineTo=2027-02-01")), /must not be after/);
});

test("date range excludes opportunities without a published deadline", () => {
  const records = [{ id: "dated", deadline: "2027-01-15T12:00:00Z" }, { id: "unknown", deadline: null }];
  assert.deepEqual(queryOpportunities(records, new URLSearchParams("deadlineFrom=2027-01-01")).data.map(item => item.id), ["dated"]);
});


test("searches summary and source notes consistently with the PostgreSQL catalogue", () => {
  const records = [
    { id: "summary", name: "Programme One", summary: "Climate adaptation research" },
    { id: "source-note", name: "Programme Two", sourceNote: "Applications require a public report" },
    { id: "unmatched", name: "Programme Three", summary: "Other work" }
  ];
  assert.deepEqual(
    queryOpportunities(records, new URLSearchParams("q=climate")).data.map(item => item.id),
    ["summary"]
  );
  assert.deepEqual(
    queryOpportunities(records, new URLSearchParams("q=public report")).data.map(item => item.id),
    ["source-note"]
  );
});
