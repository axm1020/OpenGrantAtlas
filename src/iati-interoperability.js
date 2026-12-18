import { createHash } from "node:crypto";

const MAX_TRANSACTIONS = 500;
const MAX_TEXT = 2_000;

function text(value, max = MAX_TEXT) {
  if (typeof value === "string") return value.trim().slice(0, max);
  if (typeof value === "number") return String(value).slice(0, max);
  if (Array.isArray(value)) return value.length ? text(value[0], max) : "";
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text.trim().slice(0, max);
    if (value.narrative !== undefined) return text(value.narrative, max);
    if (typeof value["#text"] === "string") return value["#text"].trim().slice(0, max);
  }
  return "";
}

function code(value) {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  return value && typeof value === "object" ? String(value.code ?? value[0]?.code ?? value["@code"] ?? "").trim() : "";
}

function date(value) {
  const item = Array.isArray(value) ? value[0] : value;
  const raw = typeof item === "string" ? item : item?.["@iso-date"] ?? item?.["iso-date"] ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw ? null : raw;
}

function amount(value) {
  const item = Array.isArray(value) ? value[0] : value;
  const raw = item && typeof item === "object" ? item.value ?? item.text ?? item["#text"] : item;
  if (raw === null || raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1_000_000_000_000_000
    ? parsed
    : null;
}

function list(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalizeOrganization(value) {
  const first = list(value)[0] ?? {};
  return {
    name: text(first.narrative ?? first, 240),
    identifier: text(first.ref ?? first['@ref'] ?? first['narrative']?.[0]?.['@xml:lang'], 255),
    role: code(first['@type'] ?? first.type) || null
  };
}

/**
 * Normalize an IATI activity JSON record into evidence-preserving funding-flow
 * facts. This adapter never turns an activity, commitment, or disbursement into
 * an open grant, eligibility claim, or proof that a need is funded.
 */
export function normalizeIatiActivity(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("IATI activity must be an object");
  }
  const identifier = text(input['iati-identifier'] ?? input.iati_identifier, 255);
  if (!identifier || identifier.length < 3) throw new TypeError("IATI activity identifier is required");

  const reportingOrg = normalizeOrganization(input['reporting-org'] ?? input.reporting_org);
  const title = text(input.title, 500);
  const descriptions = list(input.description);
  const description = descriptions.map(item => text(item.narrative ?? item)).filter(Boolean).join("\n").slice(0, 10_000);
  const status = code(input['activity-status'] ?? input.activity_status) || null;
  const recipients = list(input['recipient-country'] ?? input.recipient_country)
    .map(item => ({ code: text(item['@code'] ?? item.code, 8), percentage: amount(item['@percentage'] ?? item.percentage) }))
    .filter(item => /^[A-Z]{2,3}$/.test(item.code));
  const sectors = list(input.sector).map(item => ({
    code: text(item['@code'] ?? item.code, 20),
    vocabulary: text(item['@vocabulary'] ?? item.vocabulary, 40) || null,
    percentage: amount(item['@percentage'] ?? item.percentage),
    name: text(item['narrative'] ?? item.name, 240) || null
  })).filter(item => item.code);

  const transactions = list(input.transaction).slice(0, MAX_TRANSACTIONS).map((item, index) => {
    const type = code(item['transaction-type'] ?? item.transaction_type);
    const transactionDate = date(item['transaction-date'] ?? item.transaction_date);
    const value = item.value ?? item['value-amount'] ?? item.amount;
    const valueItem = Array.isArray(value) ? value[0] : value;
    const currency = text(valueItem?.['@currency'] ?? item.currency ?? input['@default-currency'] ?? input.default_currency, 3).toUpperCase();
    const rawAmount = amount(value);
    const valueDate = date(valueItem?.['@value-date'] ?? valueItem?.value_date) ?? transactionDate;
    const provider = normalizeOrganization(item['provider-org'] ?? item.provider_org);
    const receiver = normalizeOrganization(item['receiver-org'] ?? item.receiver_org);
    const stage = ({ "2": "commitment", "3": "disbursement", "4": "expenditure" })[type] ?? null;
    if (!stage || !transactionDate || rawAmount === null || !/^[A-Z]{3}$/.test(currency)) return null;
    return {
      sourceTransactionIndex: index,
      transactionTypeCode: type,
      stage,
      transactionDate,
      valueDate,
      amount: rawAmount,
      currency,
      provider,
      receiver,
      description: text(item.description, 500) || null
    };
  }).filter(Boolean);

  const activity = {
    standard: "IATI",
    standardVersion: text(input['@version'] ?? input.version, 20) || null,
    identifier,
    title,
    description,
    reportingOrganization: reportingOrg,
    activityStatusCode: status,
    startDate: date(list(input['activity-date'] ?? input.activity_date)
      .find(item => ["2", "start-actual"].includes(code(item['@type'] ?? item.type)))
      ?? list(input['activity-date'] ?? input.activity_date)
        .find(item => ["1", "start-planned"].includes(code(item['@type'] ?? item.type)))),
    endDate: date(list(input['activity-date'] ?? input.activity_date)
      .find(item => ["4", "end-actual"].includes(code(item['@type'] ?? item.type)))
      ?? list(input['activity-date'] ?? input.activity_date)
        .find(item => ["3", "end-planned"].includes(code(item['@type'] ?? item.type)))),
    recipientCountries: recipients,
    sectors,
    transactions
  };
  const contentHash = createHash("sha256").update(canonical(input)).digest("hex");
  return {
    activity,
    provenance: {
      standard: "IATI",
      activityIdentifier: identifier,
      contentHash,
      sourceRecordStatus: "publisher_reported",
      capturedAt: null
    },
    limitations: [
      "Publisher-reported data may be incomplete, delayed, revised, or differently scoped.",
      "A commitment, disbursement, or expenditure is not proof that a specific need is funded.",
      "Absence of a reported activity or transaction is not evidence of an unfunded need.",
      "This record does not establish grant availability, applicant eligibility, or partner consent."
    ]
  };
}
