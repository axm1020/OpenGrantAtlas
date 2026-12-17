import test from "node:test";
import assert from "node:assert/strict";
import { extractSourceCandidates, visibleSourceText } from "../src/source-extraction.js";

test("converts HTML to bounded visible text and excludes non-visible executable content", () => {
  const text = visibleSourceText(
    "<html><script>Applications close 2099-01-01</script><style>.x{display:none}</style>" +
    "<h1>Funding &amp; support</h1><p>Applicants must be registered.</p></html>"
  );
  assert.match(text, /Funding & support/);
  assert.match(text, /Applicants must be registered/);
  assert.doesNotMatch(text, /2099-01-01|display:none/);
});

test("rejects invalid or oversized source input", () => {
  assert.throws(() => visibleSourceText(null), /no larger than 1 MB/);
  assert.throws(() => visibleSourceText("x".repeat(1_000_001)), /no larger than 1 MB/);
});

test("extracts deadline candidates with exact supporting evidence and no inferred verification", () => {
  const result = extractSourceCandidates(
    "<p>Applications close on 2027-04-30. Please submit before the deadline.</p>"
  );
  const candidate = result.candidates.find(item => item.field === "deadline_date");
  assert.ok(candidate);
  assert.equal(candidate.candidateValue, "2027-04-30");
  assert.match(candidate.evidenceExcerpt, /Applications close on 2027-04-30/);
  assert.equal(candidate.extractionMethod, "deterministic_heuristic");
  assert.equal(candidate.requiresHumanReview, true);
});

test("extracts funding amounts only when the nearby context describes funding", () => {
  const result = extractSourceCandidates(
    "<p>The grant provides up to €50,000 for eligible projects. The office is at 10 Main Street.</p>"
  );
  const candidates = result.candidates.filter(item => item.field === "funding_amount");
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].candidateValue, /€50,000/);
  assert.equal(candidates[0].requiresHumanReview, true);
});

test("extracts explicit programme status and applicant eligibility signals", () => {
  const result = extractSourceCandidates(
    "<p>Applications are now open. Eligible applicants must be non-profit organisations.</p>"
  );
  assert.ok(result.candidates.some(item =>
    item.field === "programme_status_signal" && /Applications are now open/i.test(item.candidateValue)
  ));
  assert.ok(result.candidates.some(item =>
    item.field === "applicant_eligibility_signal" && /Eligible applicants must be non-profit organisations/i.test(item.candidateValue)
  ));
});

test("candidate extraction is deterministic and fingerprints normalized visible text", () => {
  const source = "<p>Call is closed.</p>";
  const first = extractSourceCandidates(source);
  const second = extractSourceCandidates(source);
  assert.deepEqual(first, second);
  assert.match(first.sourceTextSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.schemaVersion, "source-candidates-v1");
});

test("never returns more than the configured candidate cap", () => {
  const source = Array.from({ length: 40 }, (_, index) =>
    "<p>Applications close 2027-" + String(Math.floor(index / 28) + 1).padStart(2, "0") +
    "-" + String(index % 28 + 1).padStart(2, "0") + ".</p>"
  ).join(" ");
  assert.ok(extractSourceCandidates(source).candidateCount <= 20);
});
