import test from "node:test";
import assert from "node:assert/strict";
import { attachProjectRepository } from "../src/store/domains/projects/repository.js";

test("project repository attaches all tenant-scoped project persistence methods", () => {
  class FakeStore {}
  attachProjectRepository(FakeStore, {
    assertUuid() {},
    appendAuditEvent() {}
  });
  for (const method of ["createProject", "getProject", "listProjects", "addProjectEvidence", "listProjectEvidence"]) {
    assert.equal(typeof FakeStore.prototype[method], "function", method);
  }
});
