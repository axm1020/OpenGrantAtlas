export const NEED_CATEGORIES = Object.freeze([
  "agriculture", "climate", "digital_inclusion", "education", "energy",
  "governance", "health", "housing", "humanitarian", "mobility",
  "research", "water", "other"
]);
export const SHARING_SCOPES = new Set(["private", "consortium", "public"]);
export const ISO_CURRENCY = /^[A-Z]{3}$/;
export const ISO_COUNTRY = /^[A-Z]{2}$/;
export const SHA256 = /^[a-f0-9]{64}$/i;
export const MAX_TAGS = 30;
export const MAX_GEOGRAPHIES = 30;
export const CATEGORY_ALIASES = Object.freeze({
  agriculture: ["زراعة", "الزراعة", "tarım", "tarim"],
  climate: ["مناخ", "المناخ", "iklim"],
  digital_inclusion: ["الشمول الرقمي", "شمول رقمي", "dijital kapsayıcılık"],
  education: ["تعليم", "التعليم", "eğitim"],
  energy: ["طاقة", "الطاقة", "enerji"],
  governance: ["حوكمة", "الحوكمة", "yönetişim"],
  health: ["صحة", "الصحة", "sağlık"],
  housing: ["إسكان", "الاسكان", "konut"],
  humanitarian: ["إنساني", "إنسانية", "insani"],
  mobility: ["تنقل", "التنقل", "hareketlilik"],
  research: ["بحث", "البحث", "araştırma"],
  water: ["مياه", "المياه", "su"],
  other: ["أخرى", "diğer"]
});
export const CONCEPT_ALIASES = Object.freeze({
  "water treatment": ["معالجة المياه", "تنقية المياه", "su arıtma", "su arıtımı"],
  "rural health": ["الصحة الريفية", "صحة الريف", "kırsal sağlık"],
  "digital inclusion": ["الشمول الرقمي", "شمول رقمي", "dijital kapsayıcılık"],
  "renewable energy": ["الطاقة المتجددة", "yenilenebilir enerji"],
  "climate resilience": ["القدرة على التكيف مع المناخ", "iklim dayanıklılığı"],
  "food security": ["الأمن الغذائي", "gıda güvenliği"],
  "rural education": ["التعليم الريفي", "kırsal eğitim"]
});

export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const cleanText = value => typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
export function canonicalizeConceptText(value) {
  let normalized = cleanText(value).toLowerCase();
  const aliases = Object.entries(CONCEPT_ALIASES)
    .flatMap(([canonical, values]) => values.map(alias => [alias.toLowerCase(), canonical]))
    .sort((a, b) => b[0].length - a[0].length);
  for (const [alias, canonical] of aliases) {
    const pattern = new RegExp("(^|[^\\p{L}\\p{N}])" + alias.replace(/ /g, "\\s+") + "(?=$|[^\\p{L}\\p{N}])", "giu");
    normalized = normalized.replace(pattern, "$1" + canonical);
  }
  return normalized;
}
export function canonicalCategory(value) {
  const normalized = cleanText(value).toLowerCase();
  if (NEED_CATEGORIES.includes(normalized)) return normalized;
  for (const [canonical, aliases] of Object.entries(CATEGORY_ALIASES)) {
    if (aliases.some(alias => cleanText(alias).toLowerCase() === normalized)) return canonical;
  }
  return null;
}
export const uniqueStrings = values => [...new Set(values.map(canonicalizeConceptText).filter(Boolean))].sort();
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const round = value => Math.round((value + Number.EPSILON) * 1000) / 1000;

export function tokenize(value) {
  return new Set(canonicalizeConceptText(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(token => token.length > 2));
}

export function jaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

export function overlapRatio(left = [], right = []) {
  const a = new Set(uniqueStrings(left));
  const b = new Set(uniqueStrings(right));
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  return intersection / Math.min(a.size, b.size);
}

export function validEvidence(evidence) {
  if (!isRecord(evidence)) return false;
  try {
    const url = new URL(evidence.sourceUrl);
    const observedAtValid = evidence.observedAt == null
      || (typeof evidence.observedAt === "string" && Number.isFinite(Date.parse(evidence.observedAt)));
    return url.protocol === "https:" && SHA256.test(evidence.contentHash || "")
      && ["official", "research", "first_party", "other"].includes(evidence.sourceType)
      && observedAtValid;
  } catch {
    return false;
  }
}

/**
 * Validates a demand-side problem submission. Unknown values stay unknown:
 * missing budgets and beneficiary counts are never coerced to zero.
