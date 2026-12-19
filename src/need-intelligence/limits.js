import { NEED_CATEGORIES, SHARING_SCOPES, ISO_CURRENCY, ISO_COUNTRY, SHA256, MAX_TAGS, MAX_GEOGRAPHIES, CATEGORY_ALIASES, CONCEPT_ALIASES, isRecord, cleanText, canonicalizeConceptText, canonicalCategory, uniqueStrings, clamp, round, tokenize, jaccard, overlapRatio, validEvidence } from "./shared.js";

export const needIntelligenceLimits = Object.freeze({
  categories: NEED_CATEGORIES,
  sharingScopes: [...SHARING_SCOPES],
  maxTags: MAX_TAGS,
  maxGeographies: MAX_GEOGRAPHIES,
  algorithmVersion: "need-cluster-v2-multilingual-aliases",
  supportedAliasLanguages: ["ar", "en", "tr"]
});


