import { createHash } from "node:crypto";

const MAX_SOURCE_BYTES = 1_000_000;
const MAX_CANDIDATES = 20;
const MAX_EXCERPT_LENGTH = 500;

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (entity, token) => {
    const normalized = token.toLowerCase();
    if (normalized === "amp") return "&";
    if (normalized === "lt") return "<";
    if (normalized === "gt") return ">";
    if (normalized === "quot") return '"';
    if (normalized === "apos") return "'";
    if (normalized === "nbsp") return " ";
    const numeric = normalized.startsWith("#x")
      ? Number.parseInt(normalized.slice(2), 16)
      : Number.parseInt(normalized.slice(1), 10);
    if (!Number.isInteger(numeric) || numeric <= 0 || numeric > 0x10ffff ||
        (numeric >= 0xd800 && numeric <= 0xdfff)) return " ";
    try { return String.fromCodePoint(numeric); } catch { return " "; }
  });
}

export function visibleSourceText(source) {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    throw new TypeError("Source content must be a string no larger than 1 MB");
  }
  return decodeEntities(source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " "))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function excerptAt(text, start, end) {
  const from = Math.max(0, start - 110);
  const to = Math.min(text.length, Math.max(end, start + 1) + 110);
  return text.slice(from, to).slice(0, MAX_EXCERPT_LENGTH).trim();
}

function addCandidate(candidates, seen, field, value, text, start, end) {
  const normalizedValue = String(value).trim().replace(/\s+/g, " ");
  const key = field + "\u0000" + normalizedValue.toLowerCase();
  if (!normalizedValue || seen.has(key) || candidates.length >= MAX_CANDIDATES) return;
  seen.add(key);
  candidates.push({
    field,
    candidateValue: normalizedValue.slice(0, 160),
    evidenceExcerpt: excerptAt(text, start, end),
    extractionMethod: "deterministic_heuristic",
    requiresHumanReview: true
  });
}

export function extractSourceCandidates(source) {
  const text = visibleSourceText(source);
  const candidates = [];
  const seen = new Set();

  const months = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
    "Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık",
    "يناير", "فبراير", "مارس", "أبريل", "ابريل", "مايو", "يونيو", "يوليو", "أغسطس", "اغسطس", "سبتمبر", "أكتوبر", "اكتوبر", "نوفمبر", "ديسمبر"
  ].join("|");
  const datePattern = new RegExp(
    `(?<![\\\\p{L}\\\\p{N}])(?:\\\\d{4}-\\\\d{1,2}-\\\\d{1,2}|(?:${months})\\\\s+\\\\d{1,2},?\\\\s+\\\\d{4}|\\\\d{1,2}\\\\s+(?:${months})\\\\s+\\\\d{4})(?![\\\\p{L}\\\\p{N}])`,
    "giu"
  );
  const deadlineContext = /deadline|due date|submit by|submission|applications? close|closing date|apply by|proposal deadline|call closes|son başvuru|son tarih|başvuru tarihi|kapanış tarihi|başvurular.{0,30}(?:sona er|kapan)|آخر موعد|الموعد النهائي|تاريخ الإغلاق|ينتهي التقديم|التقديم حتى|إغلاق التقديم/i;
  for (const match of text.matchAll(datePattern)) {
    const start = match.index ?? 0;
    const context = text.slice(Math.max(0, start - 180), Math.min(text.length, start + match[0].length + 180));
    if (deadlineContext.test(context)) {
      addCandidate(candidates, seen, "deadline_date", match[0], text, start, start + match[0].length);
    }
  }

  const currencyCodes = "EUR|USD|GBP|CHF|CAD|AUD|TRY|SAR|AED|QAR|KWD|BHD|OMR|JPY|INR|CNY|SGD|NZD|ZAR|BRL|MXN|KRW|IDR|MYR|THB|PHP|EGP|PKR|BDT";
  const amountPattern = new RegExp(
    `(?:€|\\\\$|£|₺|﷼|¥|₹|\\\\b(?:${currencyCodes})\\\\b)\\\\s?\\\\d[\\\\d,.]*(?:\\\\s?(?:million|billion|k|m|bn|مليون|مليار))?(?:\\\\s?(?:${currencyCodes}))?|\\\\b\\\\d[\\\\d,.]*(?:\\\\s?(?:million|billion|k|m|bn|مليون|مليار))?\\\\s?(?:${currencyCodes})\\\\b`,
    "giu"
  );
  const fundingContext = /grant|funding|award|budget|financial support|up to|maximum amount|fund size|hibe|fon|finansman|bütçe|destek|azami|en fazla|منحة|تمويل|مبلغ|ميزانية|دعم مالي|حتى|قيمة التمويل/i;
  for (const match of text.matchAll(amountPattern)) {
    const start = match.index ?? 0;
    const context = text.slice(Math.max(0, start - 140), Math.min(text.length, start + match[0].length + 140));
    if (fundingContext.test(context)) {
      addCandidate(candidates, seen, "funding_amount", match[0], text, start, start + match[0].length);
    }
  }

  const statusPattern = /\\b(?:applications? (?:are )?(?:now )?(?:open|closed|paused)|(?:the )?(?:funding )?call is (?:now )?(?:open|closed)|not accepting applications|currently accepting applications|rolling applications)\\b|başvurular (?:şu anda )?(?:açık|kapandı|durduruldu)|başvurular kabul ediliyor|çağrı (?:açık|kapandı)|başvurular sona erdi|التقديم (?:مفتوح|مغلق)|باب التقديم مفتوح|أُغلق باب التقديم|الطلبات (?:مفتوحة|مغلقة)|يستقبل الطلبات|لا يستقبل الطلبات/giu;
  for (const match of text.matchAll(statusPattern)) {
    const start = match.index ?? 0;
    addCandidate(candidates, seen, "programme_status_signal", match[0], text, start, start + match[0].length);
  }

  const eligibilityPattern = /\\b(?:eligible applicants?|applicants? must|only applicants? from|eligibility requirements?|who can apply)\\b|uygun başvuru sahipleri|başvuru şartları|kimler başvurabilir|başvuru yapabilir|المتقدمون المؤهلون|شروط الأهلية|من يمكنه التقديم|يحق للجهات|يجب على المتقدمين/giu;
  for (const match of text.matchAll(eligibilityPattern)) {
    const start = match.index ?? 0;
    const remaining = text.slice(start);
    const punctuation = remaining.search(/[.!?؟۔]/);
    const end = punctuation < 0 ? Math.min(text.length, start + 240) : Math.min(start + punctuation + 1, start + 400);
    addCandidate(candidates, seen, "applicant_eligibility_signal", text.slice(start, end), text, start, end);
  }

  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  return {
    schemaVersion: "source-candidates-v1",
    sourceTextSha256: digest,
    candidateCount: candidates.length,
    candidates
  };
}
