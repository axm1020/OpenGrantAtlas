import { isIP } from "node:net";

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const RESERVED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".onion"];

function isPublicHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username && !url.password &&
      (!url.port || url.port === "443") &&
      !isIP(url.hostname) &&
      url.hostname !== "localhost" &&
      !RESERVED_HOST_SUFFIXES.some(suffix => url.hostname.endsWith(suffix));
  } catch {
    return false;
  }
}
const cleanString = (value, max = 200) => typeof value === "string" ? value.trim().slice(0, max) : "";
const stringArray = (value, maxItems = 30, maxLength = 80) =>
  Array.isArray(value) ? [...new Set(value.filter(x => typeof x === "string").map(x => cleanString(x, maxLength).toLowerCase()).filter(Boolean))].slice(0, maxItems) : [];

export function validateProject(input) {
  if (!isRecord(input)) return { ok: false, errors: ["project_must_be_object"] };
  const applicantType = cleanString(input.applicantType, 50).toLowerCase();
  const allowedApplicants = new Set(["individual", "company", "nonprofit", "research", "community", "public_body"]);
  if (applicantType && !allowedApplicants.has(applicantType)) return { ok: false, errors: ["unsupported_applicant_type"] };
  const evidenceByReference = new Map();
  if (Array.isArray(input.evidence)) {
    for (const item of input.evidence.slice(0, 100)) {
      if (!isRecord(item)) continue;
      const type = cleanString(item.type, 50).toLowerCase();
      const rawReference = cleanString(item.reference, 300);
      const title = cleanString(item.title, 160);
      if (!type || !rawReference) continue;
      try {
        if (!isPublicHttpsUrl(rawReference)) continue;
        const url = new URL(rawReference);
        url.hash = "";
        const reference = url.href;
        if (!evidenceByReference.has(reference)) {
          evidenceByReference.set(reference, { type, reference, title });
        }
      } catch {
        continue;
      }
      if (evidenceByReference.size >= 30) break;
    }
  }
  const evidence = [...evidenceByReference.values()];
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
    if (!isPublicHttpsUrl(input.sourceUrl)) throw new Error();
    const url = new URL(input.sourceUrl);
    sourceUrl = url.href;
  } catch {
    return { ok: false, errors: ["official_https_source_required"] };
  }
  if (!id || !name) return { ok: false, errors: ["id_and_name_required"] };
  return { ok: true, value: { ...input, id, name, sourceUrl } };
}

export { isRecord, cleanString, stringArray };