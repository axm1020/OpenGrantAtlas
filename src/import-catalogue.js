import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { validateOpportunity } from "./validation.js";

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function prepareCatalogueRecord(input) {
  const validated = validateOpportunity(input);
  if (!validated.ok) throw new Error(`invalid_opportunity:${validated.errors.join(",")}`);
  const item = validated.value;
  const source = new URL(item.sourceUrl);
  const funder = String(item.funder || "Unspecified funder").trim().slice(0, 200);
  const rawStatus = String(item.status || "unverified").trim().slice(0, 80);
  const knownStatuses = new Set(["open", "upcoming", "closed", "paused", "archived"]);
  const deadline = item.deadline ? new Date(item.deadline) : null;
  if (deadline && Number.isNaN(deadline.getTime())) throw new Error("invalid_deadline");
  const amountMin = item.minGrantEur == null ? null : Number(item.minGrantEur);
  const amountMax = item.maxGrantEur == null ? null : Number(item.maxGrantEur);
  for (const amount of [amountMin, amountMax]) {
    if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000)) {
      throw new Error("invalid_grant_amount");
    }
  }
  if (amountMin !== null && amountMax !== null && amountMax < amountMin) {
    throw new Error("grant_amount_range_invalid");
  }
  const sourceLastChecked = item.lastChecked && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(item.lastChecked) &&
    !Number.isNaN(Date.parse(`${item.lastChecked}T00:00:00Z`)) &&
    new Date(`${item.lastChecked}T00:00:00Z`).toISOString().slice(0, 10) === item.lastChecked
    ? item.lastChecked
    : null;
  const applicationUrl = item.applicationUrl || null;
  const snapshot = {
    ...item,
    sourceUrl: source.href,
    applicationUrl,
    funder,
    sourceStatusLabel: rawStatus
  };
  return {
    externalId: item.id,
    name: item.name.slice(0, 240),
    summary: String(item.summary || item.description || "").slice(0, 10_000),
    sourceUrl: source.href,
    applicationUrl,
    status: knownStatuses.has(rawStatus) ? rawStatus : "unverified",
    verificationStatus: "unverified",
    deadlineAt: deadline ? deadline.toISOString() : null,
    currency: amountMin !== null || amountMax !== null ? "EUR" : null,
    amountMin,
    amountMax,
    themes: Array.isArray(item.themes) ? item.themes.filter(x => typeof x === "string").slice(0, 30) : [],
    applicantTypes: Array.isArray(item.applicantTypes) ? item.applicantTypes.filter(x => typeof x === "string").slice(0, 20) : [],
    eligibilityRules: {
      geography: String(item.geography || "Review official programme rules").slice(0, 500),
      requirements: Array.isArray(item.requirements) ? item.requirements.filter(x => typeof x === "string").slice(0, 50) : []
    },
    sourceNote: String(item.sourceNote || "").slice(0, 2000),
    sourceLastChecked,
    sourceStatusLabel: rawStatus,
    fingerprint: createHash("sha256").update(canonical(snapshot)).digest("hex"),
    snapshot
  };
}

export async function importCatalogue(pool, records) {
  if (!Array.isArray(records) || records.length > 10_000) {
    throw new TypeError("Catalogue must be an array containing at most 10,000 records");
  }
  const prepared = records.map(prepareCatalogueRecord);
  const client = await pool.connect();
  let imported = 0;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('opengrant-catalogue-import', 0))");
    for (const item of prepared) {
      const funder = await client.query(
        `INSERT INTO funders (name, canonical_domain, official_website)
         VALUES ($1,$2,$3)
         ON CONFLICT (canonical_domain) DO UPDATE
           SET name = EXCLUDED.name, official_website = EXCLUDED.official_website,
               updated_at = now()
         RETURNING id`,
        [item.snapshot.funder, new URL(item.sourceUrl).hostname, item.sourceUrl]
      );
      const opportunity = await client.query(
        `INSERT INTO opportunities
          (funder_id, external_id, name, summary, source_url, application_url,
           status, verification_status, last_verified_at, next_review_at,
           deadline_at, currency, amount_min, amount_max, eligibility_rules,
           themes, applicant_types, source_fingerprint, source_note,
           source_last_checked, source_status_label)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,now(),$9,$10,$11,$12,$13::jsonb,
                 $14,$15,$16,$17,$18,$19)
         ON CONFLICT (funder_id, external_id) DO UPDATE SET
           name = EXCLUDED.name,
           summary = EXCLUDED.summary,
           source_url = EXCLUDED.source_url,
           application_url = EXCLUDED.application_url,
           status = EXCLUDED.status,
           verification_status = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.verification_status
             ELSE 'stale'
           END,
           last_verified_at = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.last_verified_at
             ELSE NULL
           END,
           next_review_at = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.next_review_at
             ELSE now()
           END,
           source_review_status = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.source_review_status
             ELSE 'pending'
           END,
           source_review_reason = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.source_review_reason
             ELSE 'catalogue_import_changed'
           END,
           source_reviewed_by = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.source_reviewed_by
             ELSE NULL
           END,
           source_reviewed_at = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.source_reviewed_at
             ELSE NULL
           END,
           source_review_notes = CASE
             WHEN opportunities.source_fingerprint = EXCLUDED.source_fingerprint
               THEN opportunities.source_review_notes
             ELSE ''
           END,
           deadline_at = EXCLUDED.deadline_at,
           currency = EXCLUDED.currency,
           amount_min = EXCLUDED.amount_min,
           amount_max = EXCLUDED.amount_max,
           eligibility_rules = EXCLUDED.eligibility_rules,
           themes = EXCLUDED.themes,
           applicant_types = EXCLUDED.applicant_types,
           source_fingerprint = EXCLUDED.source_fingerprint,
           source_note = EXCLUDED.source_note,
           source_last_checked = EXCLUDED.source_last_checked,
           source_status_label = EXCLUDED.source_status_label,
           updated_at = now()
         RETURNING id, source_fingerprint`,
        [funder.rows[0].id, item.externalId, item.name, item.summary,
          item.sourceUrl, item.applicationUrl, item.status, item.verificationStatus,
          item.deadlineAt, item.currency, item.amountMin, item.amountMax,
          JSON.stringify(item.eligibilityRules), item.themes, item.applicantTypes,
          item.fingerprint, item.sourceNote, item.sourceLastChecked, item.sourceStatusLabel]
      );
      await client.query(
        `INSERT INTO opportunity_snapshots
          (opportunity_id, content_hash, source_url, extracted_content, extraction_version)
         VALUES ($1,$2,$3,$4::jsonb,'curated-json-v1')
         ON CONFLICT (opportunity_id, content_hash) DO NOTHING`,
        [opportunity.rows[0].id, item.fingerprint, item.sourceUrl, JSON.stringify(item.snapshot)]
      );
      imported += 1;
    }
    await client.query("COMMIT");
    return { imported, count: prepared.length };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!process.env.DATABASE_ADMIN_URL) {
    throw new Error("DATABASE_ADMIN_URL is required for privileged catalogue import");
  }
  const file = resolve(process.argv[2] || "data/opportunities.json");
  const records = JSON.parse(await readFile(file, "utf8"));
  const pool = new Pool({
    connectionString: process.env.DATABASE_ADMIN_URL,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    application_name: "opengrant-atlas-catalogue-import"
  });
  try {
    const result = await importCatalogue(pool, records);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    process.stderr.write(`catalogue_import_failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}