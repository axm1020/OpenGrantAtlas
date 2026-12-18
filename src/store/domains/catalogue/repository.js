import { normalizeDateFilter } from "../../../query.js";

function mapOpportunity(row) {
  if (!row) return null;
  const rules = row.eligibility_rules && typeof row.eligibility_rules === "object"
    ? row.eligibility_rules
    : {};
  return {
    id: row.external_id || row.id,
    name: row.name,
    summary: row.summary || "",
    funder: row.funder_name || "Unspecified funder",
    themes: row.themes || [],
    minGrantEur: row.currency === "EUR" && row.amount_min !== null ? Number(row.amount_min) : null,
    maxGrantEur: row.currency === "EUR" && row.amount_max !== null ? Number(row.amount_max) : null,
    deadline: row.deadline_at ? new Date(row.deadline_at).toISOString() : null,
    status: row.source_status_label || row.status,
    verificationStatus: row.verification_status,
    lastVerifiedAt: row.last_verified_at,
    applicantTypes: row.applicant_types || [],
    geography: rules.geography || "Review official programme rules",
    requirements: Array.isArray(rules.requirements) ? rules.requirements : [],
    sourceUrl: row.source_url,
    applicationUrl: row.application_url || null,
    sourceNote: row.source_note || "",
    lastChecked: row.source_last_checked || null,
    sourceHealthStatus: row.source_health_status || "unknown",
    lastSourceCheckAt: row.last_source_check_at || null,
    lastSourceHttpStatus: row.last_source_http_status ?? null,
    updatedAt: row.updated_at
  };
}

const OPPORTUNITY_SELECT = `
  SELECT opportunity.id, opportunity.external_id, opportunity.name,
         funder.name AS funder_name, opportunity.summary,
         opportunity.source_url, opportunity.application_url,
         opportunity.status, opportunity.source_status_label,
         opportunity.verification_status, opportunity.last_verified_at,
         opportunity.next_review_at, opportunity.deadline_at,
         opportunity.currency, opportunity.amount_min, opportunity.amount_max,
         opportunity.themes, opportunity.applicant_types,
         opportunity.eligibility_rules, opportunity.source_note,
         opportunity.source_last_checked, opportunity.source_health_status,
         opportunity.last_source_check_at, opportunity.last_source_http_status,
         opportunity.created_at, opportunity.updated_at
    FROM opportunities opportunity
    LEFT JOIN funders funder ON funder.id = opportunity.funder_id
`;

export function attachCatalogueRepository(PostgresStore) {
  Object.assign(PostgresStore.prototype, {
  async listOpportunities({ query = "", status = "", verification = "", sourceHealth = "", applicantType = "", deadlineFrom = null, deadlineTo = null, sort = "deadline_asc", limit = 25, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 25;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    const rawQuery = String(query).trim().slice(0, 120);
    const q = `%${rawQuery.replace(/[\\%_]/g, character => `\\${character}`)}%`;
    const state = String(status).trim().slice(0, 40);
    const verified = String(verification).trim().slice(0, 40);
    const health = String(sourceHealth).trim().slice(0, 40);
    const applicant = String(applicantType).trim().slice(0, 40);
    const from = normalizeDateFilter(deadlineFrom);
    const to = normalizeDateFilter(deadlineTo);
    if (from && to && from > to) throw new TypeError("deadlineFrom must not be after deadlineTo");
    const sortOrders = {
      deadline_asc: "opportunity.deadline_at ASC NULLS LAST, opportunity.updated_at DESC, opportunity.id ASC",
      deadline_desc: "opportunity.deadline_at DESC NULLS LAST, opportunity.updated_at DESC, opportunity.id ASC",
      updated_desc: "opportunity.updated_at DESC, opportunity.id ASC",
      name_asc: "lower(opportunity.name) ASC, opportunity.id ASC"
    };
    const orderBy = sortOrders[sort] || sortOrders.deadline_asc;
    const filters = `WHERE ($1 = '' OR (opportunity.name || ' ' || opportunity.summary || ' ' ||
            coalesce(funder.name, '') || ' ' || opportunity.source_note || ' ' ||
            array_to_string(opportunity.themes, ' ')) ILIKE $1 ESCAPE E'\\\\')
          AND ($2 = '' OR opportunity.status = $2 OR opportunity.source_status_label = $2)
          AND ($3 = '' OR opportunity.verification_status = $3)
          AND ($4 = '' OR opportunity.source_health_status = $4)
          AND ($5 = '' OR opportunity.applicant_types @> ARRAY[$5]::text[])
          AND ($6::date IS NULL OR opportunity.deadline_at >= ($6::date::timestamp AT TIME ZONE 'UTC'))
          AND ($7::date IS NULL OR opportunity.deadline_at < (($7::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'))`;
    const [page, total] = await Promise.all([
      this.pool.query(
        `${OPPORTUNITY_SELECT} ${filters}
          ORDER BY ${orderBy}
          LIMIT $8 OFFSET $9`,
        [q, state, verified, health, applicant, from, to, safeLimit, safeOffset]
      ),
      this.pool.query(
        `SELECT count(*)::int AS count
           FROM opportunities opportunity
           LEFT JOIN funders funder ON funder.id = opportunity.funder_id
           ${filters}`,
        [q, state, verified, health, applicant, from, to]
      )
    ]);
    const count = total.rows[0]?.count ?? 0;
    return {
      data: page.rows.map(mapOpportunity),
      count,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + page.rows.length < count,
      sort: sortOrders[sort] ? sort : "deadline_asc"
    };
  },

  async getOpportunity(id) {
    const result = await this.pool.query(
      `${OPPORTUNITY_SELECT}
        WHERE opportunity.id::text = $1 OR opportunity.external_id = $1
        LIMIT 1`,
      [String(id).slice(0, 100)]
    );
    return mapOpportunity(result.rows[0] ?? null);
  },

  async listAllOpportunities() {
    const result = await this.pool.query(
      `${OPPORTUNITY_SELECT}
        ORDER BY opportunity.id ASC
        LIMIT 5001`
    );
    if (result.rows.length > 5000) {
      const error = new Error("catalogue_exceeds_matching_capacity");
      error.code = "CATALOGUE_CAPACITY_EXCEEDED";
      throw error;
    }
    return result.rows.map(mapOpportunity);
  }
  });
}
