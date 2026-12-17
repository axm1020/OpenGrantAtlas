export function parseSourceReviewerSubjects(value) {
  if (typeof value !== "string" || !value.trim()) return new Set();
  return new Set(value.split(",").map(subject => subject.trim()).filter(Boolean));
}

export function isSourceReviewer(subject, allowlist) {
  return typeof subject === "string" && subject.length > 0 &&
    allowlist instanceof Set && allowlist.has(subject);
}
