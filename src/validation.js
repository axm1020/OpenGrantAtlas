const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const cleanString = (value, max = 200) => typeof value === "string" ? value.trim().slice(0, max) : "";
const stringArray = (value, maxItems = 30, maxLength = 80) =>
  Array.isArray(value) ? [...new Set(value.filter(x => typeof x === "string").map(x => cleanString(x, maxLength).toLowerCase()).filter(Boolean))].slice(0, maxItems) : [];

export function validateProject(input) {
  if (!isRecord(input)) return { ok: false, errors: ["project_must_be_object"] };
  const applicantType = cleanString(input.applicantType, 50).toLowerCase();
  const allowedApplicants = new Set(["individual", "company", "nonprofit", "research", "community", "public_body"]);
  if (applicantType && !allowedApplicants.has(applicantType)) return { ok: false, errors: ["unsupported_applicant_type"] };
  const evidence = Array.isArray(input.evidence) ? input.evidence.slice(0, 30).flatMap(item => {
    if (!isRecord(item)) return [];
    const type = cleanString(item.type, 50).toLowerCase();
    const reference = cleanString(item.reference, 300);
    const title = cleanString(item.title, 160);
    if (!type || !reference || !/^https:\/\//i.test(reference)) return [];
    return [{ type, reference, title }];
  }) : [];
  return {
    ok: true,
    value: {
      name: cleanString(input.name, 120),
      description: cleanString(input.description, 2000),
      themes: stringArray(input.themes),
      applicantType,
      countryCode: cleanString(input.countryCode, 2).toUpperCase(),
      openSource: input.openSource === true,
      licenseSpdx: cleanString(input.licenseSpdx, 80),
      evidence
    }
  };
}

export function validateOpportunity(input) {
  if (!isRecord(input)) return { ok: false, errors: ["opportunity_must_be_object"] };
  const id = cleanString(input.id, 100);
  const name = cleanString(input.name, 200);
  let sourceUrl;
  try {
    const url = new URL(input.sourceUrl);
    if (url.protocol !== "https:") throw new Error();
    sourceUrl = url.href;
  } catch {
    return { ok: false, errors: ["official_https_source_required"] };
  }
  if (!id || !name) return { ok: false, errors: ["id_and_name_required"] };
  return { ok: true, value: { ...input, id, name, sourceUrl } };
}

export { isRecord, cleanString, stringArray };