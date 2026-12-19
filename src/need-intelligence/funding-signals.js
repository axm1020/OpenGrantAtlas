import { NEED_CATEGORIES, SHARING_SCOPES, ISO_CURRENCY, ISO_COUNTRY, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, CATEGORY_ALIASES, CONCEPT_ALIASES, isRecord, cleanText, canonicalizeConceptText, canonicalCategory, uniqueStrings, clamp, round, tokenize, jaccard, overlapRatio, validEvidence } from "./shared.js";

function signalEvidenceIsVerified(signal) {
  if (!isRecord(signal) || signal.verificationStatus !== "verified"
    || !SHA256.test(signal.contentHash || "")
    || !["official", "research", "first_party", "other"].includes(signal.sourceType)) return false;
  try {
    return new URL(signal.sourceUrl).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Ranks public funder signals by evidence-backed alignment. The score is not
 * a probability, award prediction, or evidence that a programme is planned.
 */
export function rankFundingSignals(need, signals) {
  if (!isRecord(need) || !Array.isArray(signals)) return { ok: false, errors: ["need_and_signals_required"] };
  const ranked = signals.filter(signalEvidenceIsVerified).map(signal => {
    const themeFit = overlapRatio(need.requestedCapabilities || [], signal.priorityTags || []);
    const needCategory = canonicalCategory(need.category);
    const categoryFit = needCategory && (signal.sectors || []).some(sector => canonicalCategory(sector) === needCategory) ? 1 : 0;
    const geographyFit = overlapRatio(need.geographies || [], signal.geographies || []);
    const globalFit = (signal.geographies || []).includes("GLOBAL") ? 1 : 0;
    const evidenceAgeDays = Number.isFinite(signal.evidenceAgeDays) ? Math.max(0, signal.evidenceAgeDays) : null;
    const freshness = evidenceAgeDays === null ? 0 : clamp(1 - evidenceAgeDays / 730, 0, 1);
    const components = {
      priorityAlignment: round(themeFit * 35),
      sectorAlignment: round(categoryFit * 20),
      geographyAlignment: round(Math.max(geographyFit, globalFit) * 20),
      sourceQuality: signal.sourceType === "official" ? 15 : signal.sourceType === "research" ? 10 : 5,
      freshness: round(freshness * 10)
    };
    const alignmentScore = Object.values(components).reduce((sum, value) => sum + value, 0);
    return {
      signalId: signal.id,
      funderId: signal.funderId,
      funderName: signal.funderName,
      alignmentScore,
      components,
      source: { url: signal.sourceUrl, contentHash: signal.contentHash, observedAt: signal.observedAt ?? null },
      interpretation: alignmentScore >= 65 ? "strong_evidence_alignment"
        : alignmentScore >= 40 ? "partial_evidence_alignment" : "weak_evidence_alignment",
      notEvidenceOf: ["unannounced_grant", "available_budget", "funder_intent_to_award", "eligibility", "award_probability"]
    };
  });
  return { ok: true, ranked: ranked.sort((a, b) => b.alignmentScore - a.alignmentScore || String(a.signalId).localeCompare(String(b.signalId))) };
}

