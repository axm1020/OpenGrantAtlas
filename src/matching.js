import { stringArray } from "./validation.js";

const WEIGHTS = Object.freeze({ theme: 40, applicant: 20, openSource: 20, evidence: 20 });
const clean = value => typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * Scores thematic and documentary fit only.
 * Eligibility is never inferred from client-supplied verification flags.
 * Geography is surfaced as a manual verification requirement.
 */
function deadlineSignal(value, now = new Date()) {
  if (value === null || value === undefined || value === "") {
    return { urgency: "no_deadline", deadlineDate: null, daysRemaining: null };
  }
  const raw = String(value);
  const datePart = raw.slice(0, 10);
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(datePart)) {
    return { urgency: "invalid_deadline", deadlineDate: null, daysRemaining: null };
  }
  const deadline = new Date(datePart + "T00:00:00.000Z");
  if (!Number.isFinite(deadline.getTime()) || deadline.toISOString().slice(0, 10) !== datePart ||
      !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return { urgency: "invalid_deadline", deadlineDate: null, daysRemaining: null };
  }
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysRemaining = Math.round((deadline.getTime() - today.getTime()) / 86_400_000);
  return {
    urgency: daysRemaining < 0 ? "expired" : daysRemaining <= 14 ? "closing_soon" : "closing_later",
    deadlineDate: datePart,
    daysRemaining
  };
}

/**
 * Scores thematic and documentary fit only.
 * Eligibility is never inferred from client-supplied verification flags.
 * Geography is surfaced as a manual verification requirement.
 * Deadline urgency is returned as a separate ranking signal, never blended
 * into the fit score or treated as proof that a programme is open.
 */
export function scoreOpportunity(project = {}, opportunity = {}, { now = new Date() } = {}) {
  const reasons = [];
  let score = 0;
  const projectThemes = new Set(stringArray(project.themes));
  const overlap = stringArray(opportunity.themes).filter(theme => projectThemes.has(theme));
  const themePoints = Math.round(WEIGHTS.theme * Math.min(1, overlap.length / 3));
  score += themePoints;
  reasons.push({ criterion: "theme_alignment", points: themePoints, max: WEIGHTS.theme, evidence: overlap });

  const applicant = clean(project.applicantType);
  const accepted = stringArray(opportunity.applicantTypes);
  const applicantKnown = Boolean(applicant && accepted.length);
  const applicantMatch = applicantKnown && accepted.includes(applicant);
  const applicantPoints = applicantMatch ? WEIGHTS.applicant : 0;
  score += applicantPoints;
  reasons.push({ criterion: "applicant_type_alignment", points: applicantPoints, max: WEIGHTS.applicant,
    evidence: applicantMatch ? [applicant] : [applicantKnown ? "applicant type not listed" : "applicant requirements not confirmed"] });

  const requirements = stringArray(opportunity.requirements);
  const openSourceRequired = requirements.some(x => /open.?source|free\/libre|osi-approved/.test(x));
  const license = clean(project.licenseSpdx);
  const openSourceConfirmed = project.openSource === true && Boolean(license);
  const openSourcePoints = openSourceRequired && openSourceConfirmed ? WEIGHTS.openSource : 0;
  score += openSourcePoints;
  reasons.push({ criterion: "open_source_alignment", points: openSourcePoints, max: WEIGHTS.openSource,
    evidence: openSourceRequired ? [openSourceConfirmed ? `commitment declared; license ${license}` : "open-source commitment and SPDX license required"] : ["no explicit open-source requirement recorded"] });

  const evidence = Array.isArray(project.evidence) ? project.evidence.filter(x => x && typeof x === "object" && /^https:\/\//i.test(clean(x.reference))) : [];
  const uniqueEvidence = new Set(evidence.map(x => `${clean(x.type)}|${clean(x.reference)}`));
  const evidencePoints = Math.round(WEIGHTS.evidence * Math.min(1, uniqueEvidence.size / 3));
  score += evidencePoints;
  reasons.push({ criterion: "documentary_readiness", points: evidencePoints, max: WEIGHTS.evidence, evidence: [`${uniqueEvidence.size} unique HTTPS evidence reference(s)`] });

  const blockers = [];
  if (applicantKnown && !applicantMatch) blockers.push("applicant_type_not_listed");
  if (openSourceRequired && !openSourceConfirmed) blockers.push("open_source_license_not_confirmed");
  blockers.push("geographic_eligibility_requires_official_review");
  blockers.push("programme_status_and_deadline_require_reverification");

  return {
    score: Math.min(100, Math.max(0, score)),
    timing: deadlineSignal(opportunity.deadline, now),
    label: score >= 75 ? "strong project fit" : score >= 45 ? "partial project fit" : "limited or unknown fit",
    blockers,
    reasons,
    disclaimer: "This is a prioritisation aid, not a legal eligibility decision, verification of programme status, or prediction of funding."
  };
}