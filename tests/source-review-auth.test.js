import test from "node:test";
import assert from "node:assert/strict";
import { isSourceReviewer, parseSourceReviewerSubjects } from "../src/source-review-auth.js";

test("parses a strict comma-separated OIDC subject allowlist", () => {
  const subjects = parseSourceReviewerSubjects(" curator-1,curator-2 , ,curator-1 ");
  assert.deepEqual([...subjects], ["curator-1", "curator-2"]);
  assert.equal(subjects.has("*"), false);
});

test("fails closed when no reviewer allowlist is configured", () => {
  assert.equal(parseSourceReviewerSubjects(undefined).size, 0);
  assert.equal(parseSourceReviewerSubjects(" , ").size, 0);
  assert.equal(isSourceReviewer("curator-1", new Set()), false);
});

test("authorizes only an exact verified OIDC subject match", () => {
  const subjects = parseSourceReviewerSubjects("issuer|subject-1,subject-2");
  assert.equal(isSourceReviewer("issuer|subject-1", subjects), true);
  assert.equal(isSourceReviewer("subject-1", subjects), false);
  assert.equal(isSourceReviewer("issuer|subject-1-extra", subjects), false);
  assert.equal(isSourceReviewer("", subjects), false);
});
