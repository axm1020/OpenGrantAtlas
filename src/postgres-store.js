import { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { normalizeDateFilter } from "./query.js";
import { attachFunderLifecycle } from "./funder-lifecycle-store.js";
import { createEvaluatorAppointmentSnapshot, createIndependentVerificationRecord } from "./independent-outcome-verification.js";
import { createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals } from "./source-set-amendments.js";
import { assessNeedReadiness } from "./need-intelligence.js";
import { rankNeedDeliveryPartners } from "./delivery-matching.js";


function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function appendAuditEvent(client, {
  organizationId, principalId, action, resourceType, resourceId,
  requestId = null, payload = {}
}) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [organizationId]
  );
  const previous = await client.query(
    `SELECT sequence_no, event_hash FROM audit_events
      WHERE organization_id = $1
      ORDER BY sequence_no DESC LIMIT 1`,
    [organizationId]
  );
  const sequence = BigInt(previous.rows[0]?.sequence_no ?? 0) + 1n;
  const previousHash = previous.rows[0]?.event_hash ?? null;
  const occurredAt = new Date().toISOString();
  const event = {
    organizationId, sequence: sequence.toString(), principalId, action,
    resourceType, resourceId: String(resourceId), requestId, payload,
    previousHash, occurredAt
  };
  const eventHash = createHash("sha256").update(canonicalJson(event)).digest("hex");
  const inserted = await client.query(
    `INSERT INTO audit_events
      (organization_id, sequence_no, actor_principal_id, action,
       resource_type, resource_id, request_id, payload, previous_hash,
       event_hash, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
     RETURNING id, sequence_no, action, resource_type, resource_id,
               request_id, payload, previous_hash, event_hash, occurred_at`,
    [organizationId, sequence.toString(), principalId, action, resourceType,
      String(resourceId), requestId, JSON.stringify(payload), previousHash,
      eventHash, occurredAt]
  );
  return inserted.rows[0];
}


export function verifyAuditEvents(rows, totalCount = rows.length) {
  let previousHash = null;
  let expectedSequence = 1n;
  for (const row of rows) {
    const sequence = BigInt(row.sequence_no);
    if (sequence !== expectedSequence || row.previous_hash !== previousHash) {
      return {
        valid: false,
        complete: false,
        checked: Number(expectedSequence - 1n),
        total: totalCount,
        firstInvalidSequence: String(sequence),
        reason: sequence !== expectedSequence ? "sequence_gap" : "previous_hash_mismatch"
      };
    }
    const event = {
      organizationId: row.organization_id,
      sequence: sequence.toString(),
      principalId: row.actor_principal_id,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: String(row.resource_id),
      requestId: row.request_id,
      payload: row.payload,
      previousHash: row.previous_hash,
      occurredAt: new Date(row.occurred_at).toISOString()
    };
    const calculated = createHash("sha256").update(canonicalJson(event)).digest("hex");
    if (calculated !== row.event_hash) {
      return {
        valid: false,
        complete: false,
        checked: Number(expectedSequence - 1n),
        total: totalCount,
        firstInvalidSequence: String(sequence),
        reason: "event_hash_mismatch"
      };
    }
    previousHash = row.event_hash;
    expectedSequence += 1n;
  }
  return {
    valid: true,
    complete: rows.length === totalCount,
    checked: rows.length,
    total: totalCount,
    lastSequence: rows.length ? String(expectedSequence - 1n) : "0",
    lastHash: previousHash
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value, label) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new TypeError(`A valid ${label} UUID is required`);
  }
}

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

const REQUIRED_ROLE = Object.freeze({
  read: new Set(["owner", "admin", "editor", "viewer"]),
  write: new Set(["owner", "admin", "editor"]),
  administer: new Set(["owner", "admin"])
});

export function createPostgresPool(env = process.env) {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for PostgreSQL mode");
  const configuredMax = env.PG_POOL_MAX === undefined ? 10 : Number(env.PG_POOL_MAX);
  if (!Number.isInteger(configuredMax) || configuredMax < 1 || configuredMax > 50) {
    throw new Error("PG_POOL_MAX must be an integer between 1 and 50");
  }
  return new Pool({
    connectionString: env.DATABASE_URL,
    max: configuredMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    application_name: "opengrant-atlas"
  });
}

export class PostgresStore {
  constructor(pool) {
    if (!pool || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
    this.pool = pool;
  }

  async close() {
    await this.pool.end();
  }

  async withTenant(principalId, organizationId, capability, operation) {
    if (typeof principalId !== "string" || !principalId.trim() || principalId.length > 255) {
      throw new TypeError("A verified principal ID is required");
    }
    assertUuid(organizationId, "organization");
    if (!REQUIRED_ROLE[capability]) throw new TypeError("Unknown tenant capability");

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.principal_id', $1, true), set_config('app.organization_id', $2, true)",
        [principalId, organizationId]
      );
      const membership = await client.query(
        "SELECT role FROM organization_memberships WHERE organization_id = $1 AND principal_id = $2",
        [organizationId, principalId]
      );
      const role = membership.rows[0]?.role;
      if (!REQUIRED_ROLE[capability].has(role)) {
        const error = new Error("organization_access_denied");
        error.code = "ORGANIZATION_ACCESS_DENIED";
        throw error;
      }
      const result = await operation(client, role);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }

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
  }

  async getOpportunity(id) {
    const result = await this.pool.query(
      `${OPPORTUNITY_SELECT}
        WHERE opportunity.id::text = $1 OR opportunity.external_id = $1
        LIMIT 1`,
      [String(id).slice(0, 100)]
    );
    return mapOpportunity(result.rows[0] ?? null);
  }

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

  async createUnfundedNeed(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(idempotencyKey, "idempotency key");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-submit:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint FROM unfunded_needs
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("need_idempotency_key_reused");
          error.code = "NEED_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const replay = await client.query(
          `SELECT n.id, n.organization_id, n.created_by, n.title, n.problem_statement,
                  n.category, n.geographies, n.requested_capabilities, n.urgency,
                  n.beneficiary_estimate, n.budget_currency, n.budget_min, n.budget_max,
                  n.budget_basis, n.sharing_scope, n.status, n.created_at, n.updated_at,
                  COALESCE(jsonb_agg(jsonb_build_object(
                    'id', e.id, 'sourceUrl', e.source_url, 'contentHash', e.content_hash,
                    'sourceType', e.source_type, 'reviewStatus', e.review_status,
                    'observedAt', e.observed_at, 'createdAt', e.created_at
                  )) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS evidence
             FROM unfunded_needs n LEFT JOIN need_evidence e
               ON e.organization_id = n.organization_id AND e.need_id = n.id
            WHERE n.organization_id = $1 AND n.id = $2
            GROUP BY n.id`,
          [organizationId, prior.rows[0].id]
        );
        return { ...replay.rows[0], replayed: true };
      }

      const budget = input.budget;
      const inserted = await client.query(
        `INSERT INTO unfunded_needs
          (organization_id, created_by, idempotency_key, request_fingerprint,
           title, problem_statement, category, geographies, requested_capabilities,
           urgency, beneficiary_estimate, budget_currency, budget_min, budget_max,
           budget_basis, sharing_scope, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id, organization_id, created_by, title, problem_statement,
                   category, geographies, requested_capabilities, urgency,
                   beneficiary_estimate, budget_currency, budget_min, budget_max,
                   budget_basis, sharing_scope, status, created_at, updated_at`,
        [organizationId, principalId, idempotencyKey, fingerprint, input.title,
          input.problemStatement, input.category, input.geographies,
          input.requestedCapabilities, input.urgency, input.beneficiaryEstimate,
          budget?.currency ?? null, budget?.minimum ?? null, budget?.maximum ?? null,
          budget?.basis ?? null, input.sharingScope, input.status]
      );
      const need = inserted.rows[0];
      const evidence = [];
      for (const item of input.evidence) {
        const result = await client.query(
          `INSERT INTO need_evidence
            (organization_id, need_id, source_url, content_hash, source_type,
             review_status, observed_at, submitted_by)
           VALUES ($1,$2,$3,$4,$5,'pending',$6,$7)
           ON CONFLICT (organization_id, need_id, source_url, content_hash) DO NOTHING
           RETURNING id, source_url, content_hash, source_type, review_status, observed_at, created_at`,
          [organizationId, need.id, item.sourceUrl, item.contentHash, item.sourceType,
            item.observedAt, principalId]
        );
        if (result.rows[0]) evidence.push(result.rows[0]);
      }
      await appendAuditEvent(client, {
        organizationId, principalId, action: "need.submitted",
        resourceType: "unfunded_need", resourceId: need.id, requestId,
        payload: {
          category: need.category,
          geographyCount: need.geographies.length,
          evidenceCount: evidence.length,
          sharingScope: need.sharing_scope,
          status: need.status
        }
      });
      return { ...need, evidence, replayed: false };
    });
  }

  async listUnfundedNeeds(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [page, total] = await Promise.all([
        client.query(
          `SELECT n.id, n.title, n.problem_statement, n.category, n.geographies,
                  n.requested_capabilities, n.urgency, n.beneficiary_estimate,
                  n.budget_currency, n.budget_min, n.budget_max, n.budget_basis,
                  n.sharing_scope, n.status, n.created_by, n.created_at, n.updated_at,
                  COALESCE(jsonb_agg(jsonb_build_object(
                    'id', e.id, 'sourceUrl', e.source_url, 'contentHash', e.content_hash,
                    'sourceType', e.source_type, 'reviewStatus', e.review_status,
                    'observedAt', e.observed_at, 'createdAt', e.created_at
                  )) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS evidence
             FROM unfunded_needs n
             LEFT JOIN need_evidence e
               ON e.organization_id = n.organization_id AND e.need_id = n.id
            WHERE n.organization_id = $1
            GROUP BY n.id
            ORDER BY n.updated_at DESC, n.id ASC
            LIMIT $2 OFFSET $3`,
          [organizationId, safeLimit, safeOffset]
        ),
        client.query("SELECT count(*)::int AS count FROM unfunded_needs WHERE organization_id = $1", [organizationId])
      ]);
      const count = total.rows[0]?.count ?? 0;
      return { data: page.rows, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + page.rows.length < count };
    });
  }

  async grantNeedSharingConsent(principalId, organizationId, needId, input, idempotencyKey, requestId = null) {
    assertUuid(needId, "need");
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Consent input must be an object");
    const sharingScope = input.sharingScope;
    if (!["consortium", "public"].includes(sharingScope)) throw new TypeError("Sharing scope must be consortium or public");
    const purpose = typeof input.purpose === "string" ? input.purpose.normalize("NFKC").trim() : "";
    if (purpose.length < 20 || purpose.length > 1000) throw new TypeError("Consent purpose must contain 20 to 1,000 characters");
    if (typeof input.expiresAt !== "string" || !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new TypeError("A valid consent expiry timestamp is required");
    }
    const expiresAt = new Date(input.expiresAt);
    const now = Date.now();
    if (expiresAt.getTime() <= now || expiresAt.getTime() > now + 366 * 24 * 60 * 60 * 1000) {
      throw new TypeError("Consent expiry must be within the next 366 days");
    }
    if (sharingScope === "public" && input.audienceOrganizationIds !== undefined
      && (!Array.isArray(input.audienceOrganizationIds) || input.audienceOrganizationIds.length !== 0)) {
      throw new TypeError("Public consent cannot name a restricted audience");
    }
    const audienceOrganizationIds = sharingScope === "public" ? [] : input.audienceOrganizationIds;
    if (!Array.isArray(audienceOrganizationIds) || (sharingScope === "consortium" && (audienceOrganizationIds.length < 1 || audienceOrganizationIds.length > 50))) {
      throw new TypeError("Consortium consent requires 1 to 50 audience organization UUIDs");
    }
    for (const audienceId of audienceOrganizationIds) assertUuid(audienceId, "audience organization");
    const uniqueAudience = [...new Set(audienceOrganizationIds)].sort();
    if (uniqueAudience.length !== audienceOrganizationIds.length || uniqueAudience.includes(organizationId)) {
      throw new TypeError("Audience organizations must be unique and cannot include the source organization");
    }
    const payload = { needId, sharingScope, purpose, audienceOrganizationIds: uniqueAudience, expiresAt: expiresAt.toISOString() };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");

    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-sharing-consent:${organizationId}:${needId}:${sharingScope}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint, action, sharing_scope, purpose, audience_organization_ids, expires_at
           FROM need_sharing_consent_events
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint || prior.rows[0].action !== "granted") {
          const error = new Error("need_sharing_consent_idempotency_key_reused");
          error.code = "NEED_SHARING_CONSENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const need = await client.query(
        "SELECT id, status FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
        [organizationId, needId]
      );
      if (!need.rows[0]) {
        const error = new Error("need_not_found");
        error.code = "NEED_NOT_FOUND";
        throw error;
      }
      if (need.rows[0].status !== "submitted") {
        const error = new Error("only_submitted_needs_can_be_shared");
        error.code = "NEED_NOT_SHAREABLE";
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO need_sharing_consent_events
          (organization_id, need_id, actor_principal_id, action, sharing_scope,
           purpose, audience_organization_ids, expires_at, idempotency_key,
           request_fingerprint, request_id)
         VALUES ($1,$2,$3,'granted',$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, organization_id, need_id, actor_principal_id, action,
                   sharing_scope, purpose, audience_organization_ids, expires_at, created_at`,
        [organizationId, needId, principalId, sharingScope, purpose, uniqueAudience,
          expiresAt.toISOString(), idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "need.sharing_consent.granted",
        resourceType: "need_sharing_consent", resourceId: event.id, requestId,
        payload: {
          needId, sharingScope, audienceCount: uniqueAudience.length,
          expiresAt: new Date(event.expires_at).toISOString(),
          purposeHash: createHash("sha256").update(purpose).digest("hex")
        }
      });
      return { ...event, replayed: false };
    });
  }

  async revokeNeedSharingConsent(principalId, organizationId, needId, sharingScope, idempotencyKey, requestId = null) {
    assertUuid(needId, "need");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["consortium", "public"].includes(sharingScope)) throw new TypeError("Sharing scope must be consortium or public");
    const fingerprint = createHash("sha256").update(canonicalJson({ needId, sharingScope, action: "revoked" })).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-sharing-consent:${organizationId}:${needId}:${sharingScope}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint, action, sharing_scope, purpose, audience_organization_ids, expires_at
           FROM need_sharing_consent_events
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint || prior.rows[0].action !== "revoked") {
          const error = new Error("need_sharing_consent_idempotency_key_reused");
          error.code = "NEED_SHARING_CONSENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const latest = await client.query(
        `SELECT action, purpose, audience_organization_ids, expires_at
           FROM need_sharing_consent_events
          WHERE organization_id = $1 AND need_id = $2 AND sharing_scope = $3
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [organizationId, needId, sharingScope]
      );
      if (!latest.rows[0] || latest.rows[0].action !== "granted") {
        const error = new Error("need_sharing_consent_not_active");
        error.code = "NEED_SHARING_CONSENT_NOT_ACTIVE";
        throw error;
      }
      const current = latest.rows[0];
      const inserted = await client.query(
        `INSERT INTO need_sharing_consent_events
          (organization_id, need_id, actor_principal_id, action, sharing_scope,
           purpose, audience_organization_ids, expires_at, idempotency_key,
           request_fingerprint, request_id)
         VALUES ($1,$2,$3,'revoked',$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, organization_id, need_id, actor_principal_id, action,
                   sharing_scope, purpose, audience_organization_ids, expires_at, created_at`,
        [organizationId, needId, principalId, sharingScope, current.purpose,
          current.audience_organization_ids, current.expires_at, idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "need.sharing_consent.revoked",
        resourceType: "need_sharing_consent", resourceId: event.id, requestId,
        payload: { needId, sharingScope, audienceCount: current.audience_organization_ids.length }
      });
      return { ...event, replayed: false };
    });
  }

  async listNeedSharingConsents(principalId, organizationId, needId) {
    assertUuid(needId, "need");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const need = await client.query(
        "SELECT id FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
        [organizationId, needId]
      );
      if (!need.rows[0]) {
        const error = new Error("need_not_found");
        error.code = "NEED_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `SELECT DISTINCT ON (sharing_scope)
                id, need_id, actor_principal_id, action, sharing_scope, purpose,
                audience_organization_ids, expires_at, created_at,
                (action = 'granted' AND expires_at > now()) AS active
           FROM need_sharing_consent_events
          WHERE organization_id = $1 AND need_id = $2
          ORDER BY sharing_scope, created_at DESC, id DESC`,
        [organizationId, needId]
      );
      return result.rows;
    });
  }

  async inviteNeedConsortiumPartner(principalId, sourceOrganizationId, needId, consentEventId, recipientOrganizationId, idempotencyKey, requestId = null) {
    assertUuid(needId, "need");
    assertUuid(consentEventId, "consent event");
    assertUuid(recipientOrganizationId, "recipient organization");
    assertUuid(idempotencyKey, "idempotency key");
    if (sourceOrganizationId === recipientOrganizationId) throw new TypeError("A consortium invitation must target another organization");
    const fingerprint = createHash("sha256").update(canonicalJson({
      needId, consentEventId, recipientOrganizationId
    })).digest("hex");
    return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-sharing-consent:${sourceOrganizationId}:${needId}:consortium`
      ]);
      const prior = await client.query(
        `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                need_id, consent_event_id, recipient_organization_id, invitation_expires_at
           FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        const event = prior.rows[0];
        if (event.request_fingerprint !== fingerprint || event.action !== "invited") {
          const error = new Error("need_consortium_invitation_idempotency_key_reused");
          error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...event, replayed: true };
      }
      const consent = await client.query(
        `SELECT c.id, c.expires_at, c.audience_organization_ids,
                is_current_consortium_consent_for_source($1, $2, $3, $4) AS current
           FROM need_sharing_consent_events c
          WHERE c.organization_id = $1 AND c.need_id = $2 AND c.id = $3
            AND c.action = 'granted' AND c.sharing_scope = 'consortium'`,
        [sourceOrganizationId, needId, consentEventId, recipientOrganizationId]
      );
      const consentRow = consent.rows[0];
      if (!consentRow || !consentRow.current
        || !consentRow.audience_organization_ids.some(id => id.toLowerCase() === recipientOrganizationId.toLowerCase())) {
        const error = new Error("need_consortium_consent_not_active_for_recipient");
        error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
        throw error;
      }
      const existing = await client.query(
        `SELECT invitation_id, action, invitation_expires_at
           FROM (
             SELECT DISTINCT ON (invitation_id)
                    invitation_id, action, invitation_expires_at, created_at, id
               FROM need_consortium_invitation_events
              WHERE source_organization_id = $1 AND need_id = $2
                AND consent_event_id = $3 AND recipient_organization_id = $4
              ORDER BY invitation_id, created_at DESC, id DESC
           ) current_invitations
          WHERE action IN ('invited', 'accepted') AND invitation_expires_at > now()
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [sourceOrganizationId, needId, consentEventId, recipientOrganizationId]
      );
      if (existing.rows[0]) {
        const error = new Error("need_consortium_invitation_already_active");
        error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_ACTIVE";
        throw error;
      }
      const invitationExpiresAt = new Date(Math.min(
        new Date(consentRow.expires_at).getTime(),
        Date.now() + 30 * 24 * 60 * 60 * 1000
      ));
      if (invitationExpiresAt.getTime() <= Date.now()) {
        const error = new Error("need_consortium_consent_expired");
        error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
        throw error;
      }
      const invitationId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO need_consortium_invitation_events
          (invitation_id, source_organization_id, need_id, consent_event_id,
           recipient_organization_id, actor_principal_id, action,
           invitation_expires_at, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,'invited',$7,$8,$9,$10)
         RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                   recipient_organization_id, actor_principal_id, action,
                   invitation_expires_at, created_at`,
        [invitationId, sourceOrganizationId, needId, consentEventId,
          recipientOrganizationId, principalId, invitationExpiresAt.toISOString(),
          idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId: sourceOrganizationId, principalId,
        action: "need.consortium_invitation.sent",
        resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
        payload: { needId, consentEventId, recipientOrganizationId, invitationExpiresAt: invitationExpiresAt.toISOString() }
      });
      return { ...event, replayed: false };
    });
  }

  async respondToNeedConsortiumInvitation(principalId, recipientOrganizationId, invitationId, action, idempotencyKey, requestId = null) {
    assertUuid(invitationId, "invitation");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["accepted", "declined"].includes(action)) throw new TypeError("Invitation response must be accepted or declined");
    const fingerprint = createHash("sha256").update(canonicalJson({ invitationId, action })).digest("hex");
    return this.withTenant(principalId, recipientOrganizationId, "administer", async client => {
      const prior = await client.query(
        `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                need_id, consent_event_id, recipient_organization_id, invitation_expires_at
           FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        const event = prior.rows[0];
        if (event.request_fingerprint !== fingerprint || event.action !== action
          || event.recipient_organization_id !== recipientOrganizationId) {
          const error = new Error("need_consortium_invitation_idempotency_key_reused");
          error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...event, replayed: true };
      }
      const selected = await client.query(
        `SELECT DISTINCT ON (invitation_id)
                invitation_id, source_organization_id, need_id, consent_event_id,
                recipient_organization_id, action, invitation_expires_at
           FROM need_consortium_invitation_events
          WHERE invitation_id = $1 AND recipient_organization_id = $2
          ORDER BY invitation_id, created_at DESC, id DESC`,
        [invitationId, recipientOrganizationId]
      );
      const invitation = selected.rows[0];
      if (!invitation) {
        const error = new Error("need_consortium_invitation_not_found");
        error.code = "NEED_CONSORTIUM_INVITATION_NOT_FOUND";
        throw error;
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-sharing-consent:${invitation.source_organization_id}:${invitation.need_id}:consortium`
      ]);
      const latest = await client.query(
        `SELECT action, invitation_expires_at
           FROM need_consortium_invitation_events
          WHERE invitation_id = $1 AND recipient_organization_id = $2
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [invitationId, recipientOrganizationId]
      );
      if (!latest.rows[0] || latest.rows[0].action !== "invited") {
        const error = new Error("need_consortium_invitation_already_resolved");
        error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_RESOLVED";
        throw error;
      }
      if (new Date(latest.rows[0].invitation_expires_at).getTime() <= Date.now()) {
        const error = new Error("need_consortium_invitation_expired");
        error.code = "NEED_CONSORTIUM_INVITATION_EXPIRED";
        throw error;
      }
      if (action === "accepted") {
        const consent = await client.query(
          "SELECT is_current_consortium_consent($1,$2,$3) AS current",
          [invitation.source_organization_id, invitation.need_id, invitation.consent_event_id]
        );
        if (!consent.rows[0]?.current) {
          const error = new Error("need_consortium_consent_not_active_for_recipient");
          error.code = "NEED_CONSORTIUM_CONSENT_NOT_ACTIVE";
          throw error;
        }
      }
      const inserted = await client.query(
        `INSERT INTO need_consortium_invitation_events
          (invitation_id, source_organization_id, need_id, consent_event_id,
           recipient_organization_id, actor_principal_id, action,
           invitation_expires_at, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                   recipient_organization_id, actor_principal_id, action,
                   invitation_expires_at, created_at`,
        [invitationId, invitation.source_organization_id, invitation.need_id,
          invitation.consent_event_id, recipientOrganizationId, principalId, action,
          latest.rows[0].invitation_expires_at, idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId: recipientOrganizationId, principalId,
        action: `need.consortium_invitation.${action}`,
        resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
        payload: { sourceOrganizationId: invitation.source_organization_id, needId: invitation.need_id }
      });
      return { ...event, replayed: false };
    });
  }

  async revokeNeedConsortiumInvitation(principalId, sourceOrganizationId, needId, invitationId, idempotencyKey, requestId = null) {
    assertUuid(needId, "need");
    assertUuid(invitationId, "invitation");
    assertUuid(idempotencyKey, "idempotency key");
    const fingerprint = createHash("sha256").update(canonicalJson({ needId, invitationId, action: "revoked" })).digest("hex");
    return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `need-sharing-consent:${sourceOrganizationId}:${needId}:consortium`
      ]);
      const prior = await client.query(
        `SELECT id, invitation_id, request_fingerprint, action, source_organization_id,
                need_id, consent_event_id, recipient_organization_id, invitation_expires_at
           FROM need_consortium_invitation_events WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        const event = prior.rows[0];
        if (event.request_fingerprint !== fingerprint || event.action !== "revoked") {
          const error = new Error("need_consortium_invitation_idempotency_key_reused");
          error.code = "NEED_CONSORTIUM_INVITATION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...event, replayed: true };
      }
      const latest = await client.query(
        `SELECT invitation_id, consent_event_id, recipient_organization_id, action, invitation_expires_at
           FROM need_consortium_invitation_events
          WHERE invitation_id = $1 AND source_organization_id = $2 AND need_id = $3
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [invitationId, sourceOrganizationId, needId]
      );
      if (!latest.rows[0]) {
        const error = new Error("need_consortium_invitation_not_found");
        error.code = "NEED_CONSORTIUM_INVITATION_NOT_FOUND";
        throw error;
      }
      if (!["invited", "accepted"].includes(latest.rows[0].action)) {
        const error = new Error("need_consortium_invitation_already_resolved");
        error.code = "NEED_CONSORTIUM_INVITATION_ALREADY_RESOLVED";
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO need_consortium_invitation_events
          (invitation_id, source_organization_id, need_id, consent_event_id,
           recipient_organization_id, actor_principal_id, action,
           invitation_expires_at, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,'revoked',$7,$8,$9,$10)
         RETURNING id, invitation_id, source_organization_id, need_id, consent_event_id,
                   recipient_organization_id, actor_principal_id, action,
                   invitation_expires_at, created_at`,
        [invitationId, sourceOrganizationId, needId, latest.rows[0].consent_event_id,
          latest.rows[0].recipient_organization_id, principalId, latest.rows[0].invitation_expires_at,
          idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId: sourceOrganizationId, principalId,
        action: "need.consortium_invitation.revoked",
        resourceType: "need_consortium_invitation", resourceId: invitationId, requestId,
        payload: { needId, recipientOrganizationId: latest.rows[0].recipient_organization_id }
      });
      return { ...event, replayed: false };
    });
  }

  async listPartnerProfileVerificationHistory(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const result = await client.query(
        `SELECT id, organization_id, reviewer_principal_id, decision,
                profile_fingerprint, note, request_id, created_at
           FROM partner_profile_verification_events
          WHERE organization_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2 OFFSET $3`,
        [organizationId, safeLimit, safeOffset]
      );
      return result.rows;
    });
  }

  async getPartnerProfile(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const result = await client.query(
        `SELECT organization_id, public_name, legal_name, website_url, sectors,
                geographies, capabilities, network_visibility, verification_status,
                evidence, created_by, updated_by, created_at, updated_at
           FROM partner_profiles WHERE organization_id = $1`,
        [organizationId]
      );
      return result.rows[0] ?? null;
    });
  }

  async upsertPartnerProfile(principalId, organizationId, input, requestId = null) {
    const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const result = await client.query(
        `INSERT INTO partner_profiles
          (organization_id, public_name, legal_name, website_url, sectors, geographies,
           capabilities, network_visibility, evidence, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$10)
         ON CONFLICT (organization_id) DO UPDATE SET
           public_name = EXCLUDED.public_name, legal_name = EXCLUDED.legal_name,
           website_url = EXCLUDED.website_url, sectors = EXCLUDED.sectors,
           geographies = EXCLUDED.geographies, capabilities = EXCLUDED.capabilities,
           network_visibility = EXCLUDED.network_visibility, evidence = EXCLUDED.evidence,
           updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING organization_id, public_name, legal_name, website_url, sectors,
                   geographies, capabilities, network_visibility, verification_status,
                   evidence, created_by, updated_by, created_at, updated_at`,
        [organizationId, input.publicName, input.legalName, input.websiteUrl,
          input.sectors, input.geographies, input.capabilities, input.networkVisibility,
          JSON.stringify(input.evidence), principalId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "partner.profile.updated",
        resourceType: "partner_profile", resourceId: organizationId, requestId,
        payload: { networkVisibility: input.networkVisibility, evidenceCount: input.evidence.length,
          requestFingerprint: fingerprint }
      });
      return result.rows[0];
    });
  }

  async listDiscoverablePartnerProfiles(principalId, organizationId, { limit = 50, offset = 0, sector = "", geography = "", capability = "" } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT organization_id, public_name, website_url, sectors,
                geographies, capabilities, verification_status, updated_at
           FROM partner_directory_public
          WHERE true
            AND verification_status = 'verified'
            AND ($1 = '' OR $1 = ANY(sectors))
            AND ($2 = '' OR $2 = ANY(geographies))
            AND ($3 = '' OR $3 = ANY(capabilities))
          ORDER BY public_name, organization_id
          LIMIT $4 OFFSET $5`,
        [sector, geography, capability, safeLimit, safeOffset]
      );
      return { data: result.rows, limit: safeLimit, offset: safeOffset };
    });
  }

  async declarePartnerCapacity(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(idempotencyKey, "idempotency key");
    const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
    const declarationId = randomUUID();
    return this.withTenant(principalId, organizationId, "administer", async client => {
      if (input.shareWithNetwork) {
        const verifiedProfile = await client.query(
          `SELECT 1 FROM partner_profiles
            WHERE organization_id = $1 AND network_visibility = 'discoverable'
              AND verification_status = 'verified'
              AND $2 = ANY(capabilities) AND $3 = ANY(sectors)
              AND ($4 = ANY(geographies) OR 'GLOBAL' = ANY(geographies))`,
          [organizationId, input.capability, input.sector, input.geography]
        );
        if (!verifiedProfile.rows[0]) {
          const error = new Error("partner_capacity_network_sharing_requires_verified_profile");
          error.code = "PARTNER_CAPACITY_NETWORK_SHARING_REQUIRES_VERIFIED_PROFILE";
          throw error;
        }
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `partner-capacity:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        "SELECT id, declaration_id, request_fingerprint FROM partner_capacity_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("partner_capacity_idempotency_key_reused");
          error.code = "PARTNER_CAPACITY_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const replay = await client.query(
          "SELECT * FROM partner_capacity_events WHERE id = $1",
          [prior.rows[0].id]
        );
        return { ...replay.rows[0], replayed: true };
      }
      const inserted = await client.query(
        `INSERT INTO partner_capacity_events
          (declaration_id, organization_id, action, capability, sector, geography,
           capacity_quantity, capacity_unit, window_start, window_end, share_with_network,
           actor_principal_id, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,'declared',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [declarationId, organizationId, input.capability, input.sector, input.geography,
          input.capacityQuantity, input.capacityUnit, input.windowStart, input.windowEnd,
          input.shareWithNetwork, principalId, idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "partner.capacity_declared",
        resourceType: "partner_capacity_declaration", resourceId: declarationId, requestId,
        payload: { capability: input.capability, sector: input.sector, geography: input.geography,
          capacityQuantity: input.capacityQuantity, capacityUnit: input.capacityUnit,
          windowStart: input.windowStart, windowEnd: input.windowEnd,
          shareWithNetwork: input.shareWithNetwork }
      });
      return { ...event, replayed: false };
    });
  }

  async withdrawPartnerCapacity(principalId, organizationId, declarationId, reason, idempotencyKey, requestId = null) {
    assertUuid(declarationId, "capacity declaration");
    assertUuid(idempotencyKey, "idempotency key");
    const input = { declarationId, reason: reason.trim() };
    const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `partner-capacity:${organizationId}:${declarationId}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM partner_capacity_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("partner_capacity_idempotency_key_reused");
          error.code = "PARTNER_CAPACITY_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const replay = await client.query("SELECT * FROM partner_capacity_events WHERE id = $1", [prior.rows[0].id]);
        return { ...replay.rows[0], replayed: true };
      }
      const latest = await client.query(
        `SELECT DISTINCT ON (declaration_id) *
           FROM partner_capacity_events
          WHERE declaration_id = $1 AND organization_id = $2
          ORDER BY declaration_id, created_at DESC, id DESC`,
        [declarationId, organizationId]
      );
      const current = latest.rows[0];
      if (!current) {
        const error = new Error("partner_capacity_declaration_not_found");
        error.code = "PARTNER_CAPACITY_DECLARATION_NOT_FOUND";
        throw error;
      }
      if (current.action !== "declared") {
        const error = new Error("partner_capacity_already_withdrawn");
        error.code = "PARTNER_CAPACITY_ALREADY_WITHDRAWN";
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO partner_capacity_events
          (declaration_id, organization_id, action, capability, sector, geography,
           capacity_quantity, capacity_unit, window_start, window_end, share_with_network,
           actor_principal_id, withdrawal_reason, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,'withdrawn',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [declarationId, organizationId, current.capability, current.sector, current.geography,
          current.capacity_quantity, current.capacity_unit, current.window_start, current.window_end,
          current.share_with_network, principalId, input.reason, idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "partner.capacity_withdrawn",
        resourceType: "partner_capacity_declaration", resourceId: declarationId, requestId,
        payload: { reason: input.reason }
      });
      return { ...event, replayed: false };
    });
  }

  async listPartnerCapacity(principalId, organizationId, { limit = 50, offset = 0, includeHistory = false } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const result = await client.query(
        `WITH latest AS (
           SELECT DISTINCT ON (declaration_id) *
             FROM partner_capacity_events
            WHERE organization_id = $1
            ORDER BY declaration_id, created_at DESC, id DESC
         )
         SELECT id, declaration_id, organization_id, action, capability, sector, geography,
                capacity_quantity, capacity_unit, window_start, window_end,
                share_with_network, actor_principal_id, withdrawal_reason, created_at,
                (action = 'declared' AND window_end > now() AND window_start <= now()) AS currently_available
           FROM latest
          ORDER BY window_start, declaration_id
          LIMIT $2 OFFSET $3`,
        [organizationId, safeLimit, safeOffset]
      );
      if (!includeHistory) return { data: result.rows, limit: safeLimit, offset: safeOffset };
      const history = await client.query(
        `SELECT id, declaration_id, action, capability, sector, geography,
                capacity_quantity, capacity_unit, window_start, window_end,
                share_with_network, withdrawal_reason, created_at
           FROM partner_capacity_events
          WHERE organization_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2 OFFSET $3`,
        [organizationId, safeLimit, safeOffset]
      );
      return { data: result.rows, history: history.rows, limit: safeLimit, offset: safeOffset };
    });
  }

  async createPartnerConflictDisclosure(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(input.counterpartyOrganizationId, "counterparty organization");
    assertUuid(idempotencyKey, "idempotency key");
    const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `partner-conflict:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint FROM partner_conflict_disclosure_events
          WHERE idempotency_key = $1`, [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("partner_conflict_idempotency_key_reused");
          error.code = "PARTNER_CONFLICT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const replay = await client.query(
          `SELECT id, organization_id, counterparty_organization_id, conflict_type,
                  relationship_description, disposition, valid_until, actor_principal_id, created_at
             FROM partner_conflict_disclosure_events WHERE id = $1`, [prior.rows[0].id]
        );
        return { ...replay.rows[0], replayed: true };
      }
      const inserted = await client.query(
        `INSERT INTO partner_conflict_disclosure_events
          (organization_id, counterparty_organization_id, conflict_type,
           relationship_description, disposition, valid_until, actor_principal_id,
           idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, organization_id, counterparty_organization_id, conflict_type,
                   relationship_description, disposition, valid_until, actor_principal_id, created_at`,
        [organizationId, input.counterpartyOrganizationId, input.conflictType,
          input.relationshipDescription, input.disposition, input.validUntil,
          principalId, idempotencyKey, fingerprint, requestId]
      );
      const event = inserted.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "partner.conflict_disclosed",
        resourceType: "partner_conflict_disclosure", resourceId: event.id, requestId,
        payload: { counterpartyOrganizationId: input.counterpartyOrganizationId,
          conflictType: input.conflictType, disposition: input.disposition }
      });
      return { ...event, replayed: false };
    });
  }

  async listPartnerConflictDisclosures(principalId, organizationId, { counterpartyOrganizationId = null, limit = 50, offset = 0 } = {}) {
    if (counterpartyOrganizationId) assertUuid(counterpartyOrganizationId, "counterparty organization");
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const result = await client.query(
        `SELECT id, organization_id, counterparty_organization_id, conflict_type,
                relationship_description, disposition, valid_until, actor_principal_id, created_at
           FROM partner_conflict_disclosure_events
          WHERE organization_id = $1
            AND ($2::uuid IS NULL OR counterparty_organization_id = $2)
          ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [organizationId, counterpartyOrganizationId, safeLimit, safeOffset]
      );
      return result.rows;
    });
  }

  async listNeedConsortiumInvitations(principalId, sourceOrganizationId, needId, { limit = 50, offset = 0 } = {}) {
    assertUuid(needId, "need");
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, sourceOrganizationId, "administer", async client => {
      const need = await client.query(
        "SELECT id FROM unfunded_needs WHERE organization_id = $1 AND id = $2",
        [sourceOrganizationId, needId]
      );
      if (!need.rows[0]) {
        const error = new Error("need_not_found");
        error.code = "NEED_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `SELECT DISTINCT ON (invitation_id)
                id, invitation_id, need_id, consent_event_id, recipient_organization_id,
                actor_principal_id, action, invitation_expires_at, created_at,
                (action = 'accepted' AND invitation_expires_at > now()
                  AND is_current_consortium_consent_for_source(
                    source_organization_id, need_id, consent_event_id, recipient_organization_id
                  )) AS access_granted
           FROM need_consortium_invitation_events
          WHERE source_organization_id = $1 AND need_id = $2
          ORDER BY invitation_id, created_at DESC, id DESC
          LIMIT $3 OFFSET $4`,
        [sourceOrganizationId, needId, safeLimit, safeOffset]
      );
      return result.rows;
    });
  }

  async listIncomingNeedConsortiumInvitations(principalId, recipientOrganizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, recipientOrganizationId, "administer", async client => {
      const result = await client.query(
        `SELECT DISTINCT ON (invitation_id)
                id, invitation_id, source_organization_id, need_id, consent_event_id,
                actor_principal_id, action, invitation_expires_at, created_at,
                (action = 'invited' AND invitation_expires_at > now()
                  AND is_current_consortium_consent(source_organization_id, need_id, consent_event_id)) AS pending
           FROM need_consortium_invitation_events
          WHERE recipient_organization_id = $1
          ORDER BY invitation_id, created_at DESC, id DESC
          LIMIT $2 OFFSET $3`,
        [recipientOrganizationId, safeLimit, safeOffset]
      );
      return result.rows;
    });
  }

  async listSharedNeeds(principalId, recipientOrganizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, recipientOrganizationId, "read", async client => {
      const result = await client.query(
        `SELECT n.id, n.organization_id AS source_organization_id,
                n.title, n.problem_statement, n.category, n.geographies,
                n.requested_capabilities, n.urgency, n.beneficiary_estimate,
                n.budget_currency, n.budget_min, n.budget_max,
                n.created_at, n.updated_at,
                COALESCE((
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'id', e.id,
                      'sourceUrl', e.source_url,
                      'contentHash', e.content_hash,
                      'sourceType', e.source_type,
                      'observedAt', e.observed_at,
                      'reviewedAt', e.reviewed_at
                    ) ORDER BY e.created_at, e.id
                  )
                    FROM need_evidence e
                   WHERE e.organization_id = n.organization_id
                     AND e.need_id = n.id
                     AND e.review_status = 'verified'
                ), '[]'::jsonb) AS verified_evidence
           FROM unfunded_needs n
          WHERE n.organization_id <> $1
            AND n.status = 'submitted'
            AND can_access_shared_need(n.organization_id, n.id)
          ORDER BY n.updated_at DESC, n.id
          LIMIT $2 OFFSET $3`,
        [recipientOrganizationId, safeLimit + 1, safeOffset]
      );
      const hasMore = result.rows.length > safeLimit;
      const data = hasMore ? result.rows.slice(0, safeLimit) : result.rows;
      return { data, limit: safeLimit, offset: safeOffset, hasMore };
    });
  }

  async matchDeliveryPartnersForNeed(principalId, organizationId, needId, { limit = 20 } = {}) {
    assertUuid(needId, "need");
    needId = needId.toLowerCase();
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(50, Math.max(1, limit)) : 20;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const needResult = await client.query(
        "SELECT n.id, n.organization_id, n.title, n.problem_statement, n.category, " +
        "n.geographies, n.requested_capabilities, n.urgency, n.beneficiary_estimate, " +
        "n.budget_currency, n.budget_min, n.budget_max, n.budget_basis, n.status, " +
        "COALESCE(jsonb_agg(jsonb_build_object(" +
        "'id', e.id, 'sourceUrl', e.source_url, 'contentHash', e.content_hash, " +
        "'sourceType', e.source_type, 'reviewStatus', e.review_status, 'observedAt', e.observed_at" +
        ") ORDER BY e.created_at, e.id) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS evidence " +
        "FROM unfunded_needs n LEFT JOIN need_evidence e " +
        "ON e.organization_id = n.organization_id AND e.need_id = n.id " +
        "WHERE n.organization_id = $1 AND n.id = $2 " +
        "GROUP BY n.id, n.organization_id, n.title, n.problem_statement, n.category, " +
        "n.geographies, n.requested_capabilities, n.urgency, n.beneficiary_estimate, " +
        "n.budget_currency, n.budget_min, n.budget_max, n.budget_basis, n.status",
        [organizationId, needId]
      );
      const storedNeed = needResult.rows[0];
      if (!storedNeed) {
        const error = new Error("need_not_found");
        error.code = "NEED_NOT_FOUND";
        throw error;
      }
      const asOf = new Date();
      const beneficiaryEstimate = storedNeed.beneficiary_estimate === null
        ? null : Number(storedNeed.beneficiary_estimate);
      const need = {
        id: storedNeed.id,
        organizationId: storedNeed.organization_id,
        title: storedNeed.title,
        problemStatement: storedNeed.problem_statement,
        category: storedNeed.category,
        geographies: storedNeed.geographies,
        requestedCapabilities: storedNeed.requested_capabilities,
        urgency: storedNeed.urgency,
        beneficiaryEstimate: Number.isSafeInteger(beneficiaryEstimate) ? beneficiaryEstimate : null,
        budget: storedNeed.budget_currency ? {
          currency: storedNeed.budget_currency,
          minimum: Number(storedNeed.budget_min),
          maximum: Number(storedNeed.budget_max),
          basis: storedNeed.budget_basis
        } : null,
        status: storedNeed.status,
        evidence: storedNeed.evidence
      };
      const readiness = assessNeedReadiness(need, { now: asOf });
      const capacityResult = await client.query(
        "SELECT organization_id, public_name, website_url, profile_sectors, profile_geographies, " +
        "profile_capabilities, verification_status, network_visibility, declaration_id, capability, " +
        "sector, geography, capacity_quantity, capacity_unit, window_start, window_end, share_with_network " +
        "FROM (SELECT organization_id, public_name, website_url, profile_sectors, profile_geographies, " +
        "profile_capabilities, verification_status, network_visibility, declaration_id, capability, " +
        "sector, geography, capacity_quantity, capacity_unit, window_start, window_end, share_with_network, " +
        "row_number() OVER (PARTITION BY organization_id ORDER BY window_start DESC, window_end DESC, declaration_id) AS partner_capacity_rank " +
        "FROM partner_capacity_directory_public WHERE organization_id <> $1 " +
        "AND window_end > now() AND window_start <= now() + interval '180 days') capacity " +
        "WHERE partner_capacity_rank <= 10 " +
        "ORDER BY window_start DESC, window_end DESC, organization_id, declaration_id LIMIT 1000",
        [organizationId]
      );
      const capacities = capacityResult.rows.map(row => ({
        organizationId: row.organization_id,
        publicName: row.public_name,
        websiteUrl: row.website_url,
        profileSectors: row.profile_sectors,
        profileGeographies: row.profile_geographies,
        profileCapabilities: row.profile_capabilities,
        verificationStatus: row.verification_status,
        networkVisibility: row.network_visibility,
        declarationId: row.declaration_id,
        capability: row.capability,
        sector: row.sector,
        geography: row.geography,
        capacityQuantity: row.capacity_quantity,
        capacityUnit: row.capacity_unit,
        windowStart: row.window_start,
        windowEnd: row.window_end,
        shareWithNetwork: row.share_with_network
      }));
      const ranked = rankNeedDeliveryPartners(need, capacities, { asOf, limit: safeLimit });
      return {
        ...ranked,
        needId,
        readiness: readiness.ok ? {
          score: readiness.readinessScore,
          interpretation: readiness.interpretation,
          gaps: readiness.gaps,
          verifiedEvidenceCount: readiness.evidence.verifiedReferenceCount
        } : { ok: false, errors: readiness.errors },
        networkScope: "verified_discoverable_profiles_with_explicitly_shared_active_capacity"
      };
    });
  }

  async listPublicNetworkInsights(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `WITH public_needs AS (
           SELECT n.organization_id, n.id, n.category, g.geography,
                  n.beneficiary_estimate, n.urgency
             FROM unfunded_needs n
             CROSS JOIN LATERAL unnest(n.geographies) AS g(geography)
            WHERE n.status = 'submitted'
              AND is_public_shared_need(n.organization_id, n.id)
              AND EXISTS (
                SELECT 1 FROM need_evidence e
                 WHERE e.organization_id = n.organization_id
                   AND e.need_id = n.id
                   AND e.review_status = 'verified'
              )
         ),
         per_organization AS (
           SELECT organization_id, category, geography,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY beneficiary_estimate)
                    FILTER (WHERE beneficiary_estimate IS NOT NULL) AS median_beneficiaries,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY urgency) AS median_urgency
             FROM public_needs
            GROUP BY organization_id, category, geography
         ),
         cohorts AS (
           SELECT category, geography, count(*)::integer AS organization_count,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY median_beneficiaries)
                    FILTER (WHERE median_beneficiaries IS NOT NULL) AS median_beneficiaries,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY median_urgency) AS median_urgency
             FROM per_organization
            GROUP BY category, geography
           HAVING count(*) >= 5
         )
         SELECT category, geography,
                CASE
                  WHEN organization_count < 10 THEN '5-9'
                  WHEN organization_count < 25 THEN '10-24'
                  WHEN organization_count < 50 THEN '25-49'
                  ELSE '50+'
                END AS organization_cohort_band,
                CASE
                  WHEN median_beneficiaries IS NULL THEN 'not_reported'
                  WHEN median_beneficiaries < 1000 THEN 'under_1k'
                  WHEN median_beneficiaries < 10000 THEN '1k_9k'
                  WHEN median_beneficiaries < 100000 THEN '10k_99k'
                  ELSE '100k_plus'
                END AS beneficiary_scale_band,
                CASE
                  WHEN median_urgency <= 2 THEN 'low'
                  WHEN median_urgency <= 3 THEN 'moderate'
                  ELSE 'high'
                END AS urgency_band
           FROM cohorts
          ORDER BY category, geography
          LIMIT 100`
      );
      return { data: result.rows, minimumCohort: 5, filters: "fixed_public_scope_category_geography" };
    });
  }

  async createProject(principalId, organizationId, input, requestId = null) {
    return this.withTenant(principalId, organizationId, "write", async client => {
      const result = await client.query(
        `INSERT INTO projects
          (organization_id, created_by, name, description, applicant_type,
           country_code, themes, open_source, license_spdx)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, organization_id, created_by, name, description,
                   applicant_type, country_code, themes, open_source,
                   license_spdx, created_at, updated_at`,
        [organizationId, principalId, input.name, input.description || "",
          input.applicantType || null, input.countryCode || null,
          input.themes || [], input.openSource === true, input.licenseSpdx || null]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "project.created",
        resourceType: "project", resourceId: result.rows[0].id, requestId,
        payload: { applicantType: input.applicantType || null, openSource: input.openSource === true }
      });
      return result.rows[0];
    });
  }

  async getProject(principalId, organizationId, projectId) {
    assertUuid(projectId, "project");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT id, organization_id, created_by, name, description, applicant_type,
                country_code, themes, open_source, license_spdx, created_at, updated_at
           FROM projects WHERE organization_id = $1 AND id = $2`,
        [organizationId, projectId]
      );
      return result.rows[0] ?? null;
    });
  }

  async listProjects(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [page, total] = await Promise.all([
        client.query(
          `SELECT id, name, description, applicant_type, country_code, themes,
                  open_source, license_spdx, created_at, updated_at
             FROM projects
            WHERE organization_id = $1
            ORDER BY updated_at DESC, id ASC
            LIMIT $2 OFFSET $3`,
          [organizationId, safeLimit, safeOffset]
        ),
        client.query(
          "SELECT count(*)::int AS count FROM projects WHERE organization_id = $1",
          [organizationId]
        )
      ]);
      const count = total.rows[0]?.count ?? 0;
      return {
        data: page.rows,
        count,
        limit: safeLimit,
        offset: safeOffset,
        hasMore: safeOffset + page.rows.length < count
      };
    });
  }

  async addProjectEvidence(principalId, organizationId, projectId, evidence, requestId = null) {
    assertUuid(projectId, "project");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const result = await client.query(
        `INSERT INTO project_evidence
          (organization_id, project_id, evidence_type, title, reference_url, content_hash)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (project_id, reference_url) DO NOTHING
         RETURNING id, project_id, evidence_type, title, reference_url, content_hash, created_at`,
        [organizationId, projectId, evidence.type, evidence.title || "",
          evidence.reference, evidence.contentHash || null]
      );
      if (result.rows[0]) {
        await appendAuditEvent(client, {
          organizationId, principalId, action: "project.evidence_added",
          resourceType: "project", resourceId: projectId, requestId,
          payload: { evidenceType: evidence.type, referenceHost: new URL(evidence.reference).host }
        });
      }
      return result.rows[0] ?? null;
    });
  }

  async listProjectEvidence(principalId, organizationId, projectId) {
    assertUuid(projectId, "project");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT id, evidence_type, title, reference_url, content_hash, reviewed_by, reviewed_at, created_at
           FROM project_evidence
          WHERE organization_id = $1 AND project_id = $2
          ORDER BY created_at ASC, id ASC`,
        [organizationId, projectId]
      );
      return result.rows;
    });
  }

  async recordMatchRun(principalId, organizationId, projectId, record, requestId = null) {
    assertUuid(projectId, "project");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const result = await client.query(
        `INSERT INTO match_runs
          (organization_id, project_id, algorithm_version, input_fingerprint, catalogue_fingerprint, results, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
         RETURNING id, project_id, algorithm_version, input_fingerprint, catalogue_fingerprint, created_at`,
        [organizationId, projectId, record.algorithmVersion, record.inputFingerprint,
          record.catalogueFingerprint, JSON.stringify(record.results), principalId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "project.match_completed",
        resourceType: "match_run", resourceId: result.rows[0].id, requestId,
        payload: { algorithmVersion: record.algorithmVersion, resultCount: Array.isArray(record.results) ? record.results.length : 0 }
      });
      return result.rows[0];
    });
  }


  async createComplianceAssessment(principalId, organizationId, input, requestId = null) {
    assertUuid(input.idempotencyKey, "idempotency key");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const requestFingerprint = createHash("sha256").update(canonicalJson({ projectId: input.projectId || null, jurisdiction: input.jurisdiction, actor: input.actor, assessment: input.assessment })).digest("hex");
      if (input.projectId) {
        assertUuid(input.projectId, "project");
        const project = await client.query(
          "SELECT id FROM projects WHERE organization_id = $1 AND id = $2",
          [organizationId, input.projectId]
        );
        if (!project.rows[0]) {
          const error = new Error("project_not_found");
          error.code = "COMPLIANCE_PROJECT_NOT_FOUND";
          throw error;
        }
      }
      const inserted = await client.query(
        `INSERT INTO compliance_assessments
          (organization_id, project_id, jurisdiction, actor, ruleset_version, scope_status, assessment, created_by, idempotency_key, request_fingerprint)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
         ON CONFLICT (organization_id, idempotency_key) DO NOTHING
         RETURNING id, organization_id, project_id, jurisdiction, actor, ruleset_version,
                   scope_status, created_by, created_at, updated_at`,
        [organizationId, input.projectId || null, input.jurisdiction, input.actor,
          input.assessment.rulesetVersion, input.assessment.scopeStatus,
          JSON.stringify(input.assessment), principalId, input.idempotencyKey, requestFingerprint]
      );
      if (!inserted.rows[0]) {
        const existing = await client.query("SELECT id, organization_id, project_id, jurisdiction, actor, ruleset_version, scope_status, created_by, created_at, updated_at, request_fingerprint, (SELECT count(*)::int FROM compliance_tasks t WHERE t.assessment_id = compliance_assessments.id) AS task_count FROM compliance_assessments WHERE organization_id = $1 AND idempotency_key = $2 AND created_by = $3", [organizationId, input.idempotencyKey, principalId]);
        if (!existing.rows[0] || existing.rows[0].request_fingerprint !== requestFingerprint) {
          const error = new Error("compliance_idempotency_key_reused");
          error.code = "COMPLIANCE_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const replayed = { ...existing.rows[0] };
        delete replayed.request_fingerprint;
        replayed.replayed = true;
        return replayed;
      }
      const assessment = inserted.rows[0];
      const tasks = input.assessment.tasks || [];
      for (const task of tasks) {
        const status = ["complete","in_progress","missing","needs_review","not_assessed","not_applicable"].includes(task.status)
          ? task.status : "not_assessed";
        const approved = task.reviewerApprovedNotApplicable === true;
        await client.query(
          `INSERT INTO compliance_tasks
            (organization_id, assessment_id, rule_id, title, actor, citation, applicability,
             status, reviewer_approved_not_applicable, required_evidence, owner, due_date,
             estimated_hours, estimated_effort_cost, currency, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
          [organizationId, assessment.id, task.id, task.title, task.actor, task.citation,
            task.applicability, status, approved, JSON.stringify(task.requiredEvidence || []),
            task.owner || null, task.dueDate || null, task.estimatedHours ?? null,
            task.estimatedEffortCost ?? null, task.currency || null, principalId]
        );
      }
      await client.query(
        "UPDATE compliance_assessments SET updated_at = now() WHERE id = $1",
        [assessment.id]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "compliance.assessment_created",
        resourceType: "compliance_assessment", resourceId: assessment.id, requestId,
        payload: { jurisdiction: input.jurisdiction, actor: input.actor, taskCount: tasks.length, rulesetVersion: input.assessment.rulesetVersion }
      });
      return { ...assessment, task_count: tasks.length };
    });
  }

  async listComplianceAssessments(principalId, organizationId, { limit = 25, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 25;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [page, total] = await Promise.all([
        client.query(
          `SELECT a.id, a.project_id, a.jurisdiction, a.actor, a.ruleset_version,
                  a.scope_status, a.created_by, a.created_at, a.updated_at,
                  count(t.id)::int AS task_count,
                  count(t.id) FILTER (WHERE t.status = 'complete')::int AS completed_count,
                  count(t.id) FILTER (WHERE t.status IN ('missing','needs_review'))::int AS attention_count,
                  count(t.id) FILTER (WHERE t.applicability = 'needs_confirmation')::int AS confirmation_count
             FROM compliance_assessments a
             LEFT JOIN compliance_tasks t ON t.assessment_id = a.id AND t.organization_id = a.organization_id
            WHERE a.organization_id = $1
            GROUP BY a.id
            ORDER BY a.updated_at DESC, a.id
            LIMIT $2 OFFSET $3`,
          [organizationId, safeLimit, safeOffset]
        ),
        client.query("SELECT count(*)::int AS count FROM compliance_assessments WHERE organization_id = $1", [organizationId])
      ]);
      const count = total.rows[0]?.count ?? 0;
      return { data: page.rows, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + page.rows.length < count };
    });
  }

  async getComplianceAssessment(principalId, organizationId, assessmentId) {
    assertUuid(assessmentId, "compliance assessment");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [assessment, tasks] = await Promise.all([
        client.query(
          `SELECT id, project_id, jurisdiction, actor, ruleset_version, scope_status,
                  assessment, created_by, created_at, updated_at
             FROM compliance_assessments WHERE organization_id = $1 AND id = $2`,
          [organizationId, assessmentId]
        ),
        client.query(
          `SELECT id, rule_id, title, actor, citation, applicability, status,
                  reviewer_approved_not_applicable, required_evidence, owner, due_date,
                  estimated_hours, estimated_effort_cost, currency, version,
                  updated_by, created_at, updated_at
             FROM compliance_tasks WHERE organization_id = $1 AND assessment_id = $2
            ORDER BY created_at, id`,
          [organizationId, assessmentId]
        )
      ]);
      if (!assessment.rows[0]) return null;
      return { ...assessment.rows[0], tasks: tasks.rows };
    });
  }

  async updateComplianceTask(principalId, organizationId, assessmentId, taskId, input, requestId = null) {
    assertUuid(assessmentId, "compliance assessment");
    assertUuid(taskId, "compliance task");
    return this.withTenant(principalId, organizationId, "write", async (client, role) => {
      if (input.status === "not_applicable" && input.reviewerApprovedNotApplicable !== true) {
        throw new TypeError("Reviewer approval is required to mark a task not applicable");
      }
      if (input.reviewerApprovedNotApplicable === true && !["owner","admin"].includes(role)) {
        const error = new Error("compliance_reviewer_role_required");
        error.code = "ORGANIZATION_ACCESS_DENIED";
        throw error;
      }
      const current = await client.query(
        "SELECT id, version, status FROM compliance_tasks WHERE organization_id = $1 AND assessment_id = $2 AND id = $3",
        [organizationId, assessmentId, taskId]
      );
      if (!current.rows[0]) {
        const error = new Error("compliance_task_not_found");
        error.code = "COMPLIANCE_TASK_NOT_FOUND";
        throw error;
      }
      if (current.rows[0].version !== input.expectedVersion) {
        const error = new Error("compliance_task_version_conflict");
        error.code = "COMPLIANCE_TASK_VERSION_CONFLICT";
        throw error;
      }
      const result = await client.query(
        `UPDATE compliance_tasks
            SET status = $4,
                reviewer_approved_not_applicable = CASE WHEN $4 = 'not_applicable' THEN true ELSE false END,
                owner = CASE WHEN $5 THEN $6 ELSE owner END,
                due_date = CASE WHEN $7 THEN $8::date ELSE due_date END,
                estimated_hours = CASE WHEN $9 THEN $10::numeric ELSE estimated_hours END,
                estimated_effort_cost = CASE WHEN $11 THEN $12::numeric ELSE estimated_effort_cost END,
                currency = CASE WHEN $13 THEN $14 ELSE currency END,
                version = version + 1, updated_by = $15, updated_at = now()
          WHERE organization_id = $1 AND assessment_id = $2 AND id = $3 AND version = $16
          RETURNING id, rule_id, title, actor, citation, applicability, status,
                    reviewer_approved_not_applicable, required_evidence, owner, due_date,
                    estimated_hours, estimated_effort_cost, currency, version, updated_by, updated_at`,
        [organizationId, assessmentId, taskId, input.status,
          Object.hasOwn(input, "owner"), input.owner ?? null,
          Object.hasOwn(input, "dueDate"), input.dueDate ?? null,
          Object.hasOwn(input, "estimatedHours"), input.estimatedHours ?? null,
          Object.hasOwn(input, "estimatedEffortCost"), input.estimatedEffortCost ?? null,
          Object.hasOwn(input, "currency"), input.currency ?? null,
          principalId, input.expectedVersion]
      );
      if (!result.rows[0]) {
        const error = new Error("compliance_task_version_conflict");
        error.code = "COMPLIANCE_TASK_VERSION_CONFLICT";
        throw error;
      }
      await client.query("UPDATE compliance_assessments SET updated_at = now() WHERE organization_id = $1 AND id = $2", [organizationId, assessmentId]);
      await appendAuditEvent(client, {
        organizationId, principalId, action: "compliance.task_updated",
        resourceType: "compliance_task", resourceId: taskId, requestId,
        payload: { assessmentId, status: input.status, version: result.rows[0].version }
      });
      return result.rows[0];
    });
  }

  async linkComplianceTaskEvidence(principalId, organizationId, assessmentId, taskId, evidenceId, requestId = null) {
    return this.withTenant(principalId, organizationId, "write", async client => {
      const result = await client.query(
        `INSERT INTO compliance_task_evidence
          (organization_id, assessment_id, task_id, project_evidence_id, linked_by)
         SELECT $1, t.assessment_id, t.id, e.id, $2
           FROM compliance_tasks t
           JOIN project_evidence e ON e.id = $5 AND e.organization_id = t.organization_id
          WHERE t.organization_id = $1 AND t.assessment_id = $3 AND t.id = $4
         ON CONFLICT (organization_id, task_id, project_evidence_id) DO NOTHING
         RETURNING id, organization_id, assessment_id, task_id, project_evidence_id,
                   linked_by, review_status, reviewed_by, reviewed_at, review_note, created_at`,
        [organizationId, principalId, assessmentId, taskId, evidenceId]
      );
      if (!result.rows[0]) {
        const existing = await client.query(
          `SELECT l.id, l.organization_id, l.assessment_id, l.task_id, l.project_evidence_id,
                  l.linked_by, l.review_status, l.reviewed_by, l.reviewed_at, l.review_note, l.created_at
             FROM compliance_task_evidence l
            WHERE l.organization_id = $1 AND l.assessment_id = $2 AND l.task_id = $3 AND l.project_evidence_id = $4`,
          [organizationId, assessmentId, taskId, evidenceId]
        );
        if (existing.rows[0]) return { ...existing.rows[0], replayed: true };
        const error = new Error("compliance_evidence_or_task_not_found");
        error.code = "COMPLIANCE_EVIDENCE_OR_TASK_NOT_FOUND";
        throw error;
      }
      const linked = result.rows[0];
      await appendAuditEvent(client, {
        organizationId, principalId, action: "compliance.evidence_linked",
        resourceType: "compliance_task_evidence", resourceId: linked.id, requestId,
        payload: { assessmentId, taskId, evidenceId, reviewStatus: "pending" }
      });
      return linked;
    });
  }

  async listComplianceTaskEvidence(principalId, organizationId, assessmentId, taskId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT l.id, l.assessment_id, l.task_id, l.project_evidence_id,
                l.linked_by, l.review_status, l.reviewed_by, l.reviewed_at,
                l.review_note, l.created_at, e.evidence_type, e.title,
                e.reference_url, e.content_hash, e.reviewed_by AS source_reviewed_by,
                e.reviewed_at AS source_reviewed_at
           FROM compliance_task_evidence l
           JOIN project_evidence e ON e.id = l.project_evidence_id
             AND e.organization_id = l.organization_id
          WHERE l.organization_id = $1 AND l.assessment_id = $2 AND l.task_id = $3
          ORDER BY l.created_at DESC, l.id`,
        [organizationId, assessmentId, taskId]
      );
      return result.rows;
    });
  }

  async reviewComplianceTaskEvidence(principalId, organizationId, linkId, input, requestId = null) {
    return this.withTenant(principalId, organizationId, "write", async client => {
      const membership = await client.query(
        `SELECT role FROM organization_memberships
          WHERE organization_id = $1 AND principal_id = $2`,
        [organizationId, principalId]
      );
      if (!["owner","admin"].includes(membership.rows[0]?.role)) {
        const error = new Error("organization_access_denied");
        error.code = "ORGANIZATION_ACCESS_DENIED";
        throw error;
      }
      const result = await client.query(
        `UPDATE compliance_task_evidence
            SET review_status = $3, reviewed_by = $2, reviewed_at = now(), review_note = $4
          WHERE organization_id = $1 AND id = $5 AND review_status = 'pending'
          RETURNING id, assessment_id, task_id, project_evidence_id, review_status,
                    reviewed_by, reviewed_at, review_note`,
        [organizationId, principalId, input.reviewStatus, input.reviewNote ?? null, linkId]
      );
      if (!result.rows[0]) {
        const existing = await client.query(
          "SELECT id, review_status FROM compliance_task_evidence WHERE organization_id = $1 AND id = $2",
          [organizationId, linkId]
        );
        if (!existing.rows[0]) {
          const error = new Error("COMPLIANCE_EVIDENCE_OR_TASK_NOT_FOUND");
          error.code = "COMPLIANCE_EVIDENCE_OR_TASK_NOT_FOUND";
          throw error;
        }
        const error = new Error("compliance_evidence_already_reviewed");
        error.code = "COMPLIANCE_EVIDENCE_ALREADY_REVIEWED";
        throw error;
      }
      await appendAuditEvent(client, {
        organizationId, principalId, action: "compliance.evidence_reviewed",
        resourceType: "compliance_task_evidence", resourceId: linkId, requestId,
        payload: { reviewStatus: input.reviewStatus }
      });
      return result.rows[0];
    });
  }

  async getComplianceOperationsSummary(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [totals, statuses, overdue] = await Promise.all([
        client.query(
          `SELECT
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable'))::int AS active_tasks,
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable') AND due_date < CURRENT_DATE)::int AS overdue_tasks,
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable') AND due_date >= CURRENT_DATE AND due_date <= CURRENT_DATE + 7)::int AS due_within_7_days,
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable') AND due_date >= CURRENT_DATE AND due_date <= CURRENT_DATE + 30)::int AS due_within_30_days,
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable') AND owner IS NULL)::int AS unassigned_active_tasks,
             count(*) FILTER (WHERE status IN ('missing','needs_review'))::int AS attention_required_tasks,
             count(*) FILTER (WHERE status NOT IN ('complete','not_applicable') AND due_date IS NULL)::int AS active_tasks_without_due_date
           FROM compliance_tasks
          WHERE organization_id = $1`,
          [organizationId]
        ),
        client.query(
          `SELECT status, count(*)::int AS count
             FROM compliance_tasks
            WHERE organization_id = $1
            GROUP BY status ORDER BY status`,
          [organizationId]
        ),
        client.query(
          `SELECT t.id, t.assessment_id, t.rule_id, t.title, t.status, t.owner,
                  t.due_date, (CURRENT_DATE - t.due_date)::int AS days_overdue,
                  a.jurisdiction, a.actor, a.ruleset_version, a.project_id,
                  p.name AS project_name
             FROM compliance_tasks t
             JOIN compliance_assessments a ON a.id = t.assessment_id AND a.organization_id = t.organization_id
             LEFT JOIN projects p ON p.id = a.project_id AND p.organization_id = a.organization_id
            WHERE t.organization_id = $1
              AND t.due_date < CURRENT_DATE
              AND t.status NOT IN ('complete','not_applicable')
            ORDER BY t.due_date ASC, t.id
            LIMIT 10`,
          [organizationId]
        )
      ]);
      const scope = await client.query(
        `SELECT count(*)::int AS count
           FROM compliance_assessments
          WHERE organization_id = $1 AND scope_status = 'scope_confirmation_required'`,
        [organizationId]
      );
      return {
        generatedAt: new Date().toISOString(),
        metrics: totals.rows[0] || {},
        scopeConfirmationAssessments: scope.rows[0]?.count ?? 0,
        tasksByStatus: Object.fromEntries(statuses.rows.map(row => [row.status, row.count])),
        overdueWorkItems: overdue.rows
      };
    });
  }

  async createFundingProgramConcept(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || typeof input.title !== "string" || input.title.trim().length < 8 || input.title.trim().length > 240
      || !input.concept || typeof input.concept !== "object" || Array.isArray(input.concept)) {
      throw new TypeError("A title and structured concept object are required");
    }
    const sourceNeedIds = input.sourceNeedIds;
    if (!Array.isArray(sourceNeedIds) || sourceNeedIds.length < 2 || sourceNeedIds.length > 30) {
      throw new TypeError("A candidate must reference between 2 and 30 source needs");
    }
    for (const id of sourceNeedIds) assertUuid(id, "source need");
    const uniqueNeedIds = [...new Set(sourceNeedIds.map(id => id.toLowerCase()))].sort();
    if (uniqueNeedIds.length !== sourceNeedIds.length) throw new TypeError("Source need IDs must be unique");
    const conceptJson = canonicalJson(input.concept);
    if (Buffer.byteLength(conceptJson, "utf8") > 50_000) throw new TypeError("Concept snapshot exceeds 50 KB");
    const title = input.title.trim();
    const fingerprint = createHash("sha256").update(canonicalJson({
      title, concept: input.concept, sourceNeedIds: uniqueNeedIds
    })).digest("hex");

    return this.withTenant(principalId, organizationId, "write", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `funding-program-concept-create:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        `SELECT id, request_fingerprint FROM funding_program_concepts
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("funding_program_concept_idempotency_key_reused");
          error.code = "FUNDING_PROGRAM_CONCEPT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const existing = await client.query(
          `SELECT c.id, c.title, c.concept, c.source_need_ids, c.lifecycle_state,
                  c.version, c.created_at, c.updated_at, r.snapshot_sha256,
                  r.source_organization_ids
             FROM funding_program_concepts c
             JOIN funding_program_concept_revisions r
               ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
            WHERE c.organization_id = $1 AND c.id = $2`,
          [organizationId, prior.rows[0].id]
        );
        const summary = await client.query(
          "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
          [organizationId, prior.rows[0].id, existing.rows[0].version]
        );
        const approvalSummary = summary.rows[0];
        return {
          ...existing.rows[0], approvalSummary,
          readyForPartnerOutreach: approvalSummary.total_originators > 0
            && approvalSummary.approved_originators === approvalSummary.total_originators
            && approvalSummary.source_access_valid === true,
          replayed: true
        };
      }

      const needs = await client.query(
        `SELECT n.id, n.organization_id
           FROM unfunded_needs n
          WHERE n.id = ANY($1::uuid[]) AND n.status = 'submitted'
            AND EXISTS (
              SELECT 1 FROM need_evidence e
               WHERE e.organization_id = n.organization_id AND e.need_id = n.id
                 AND e.review_status = 'verified'
            )
          ORDER BY n.id`,
        [uniqueNeedIds]
      );
      if (needs.rows.length !== uniqueNeedIds.length) {
        const error = new Error("candidate_source_needs_must_be_accessible_and_evidence_verified");
        error.code = "FUNDING_PROGRAM_CONCEPT_SOURCE_NEEDS_NOT_VERIFIED";
        throw error;
      }
      const originatorOrganizationIds = [...new Set(needs.rows.map(row => row.organization_id))].sort();
      const snapshot = {
        title, concept: input.concept, sourceNeedIds: uniqueNeedIds,
        sourceOrganizationIds: originatorOrganizationIds, version: 1
      };
      const snapshotHash = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const inserted = await client.query(
        `INSERT INTO funding_program_concepts
          (organization_id, created_by, title, concept, source_need_ids,
           lifecycle_state, version, idempotency_key, request_fingerprint)
         VALUES ($1,$2,$3,$4::jsonb,$5,'awaiting_consent',1,$6,$7)
         RETURNING id, title, concept, source_need_ids, lifecycle_state, version, created_at, updated_at`,
        [organizationId, principalId, title, JSON.stringify(input.concept),
          uniqueNeedIds, idempotencyKey, fingerprint]
      );
      const candidate = inserted.rows[0];
      await client.query(
        `INSERT INTO funding_program_concept_revisions
          (organization_id, concept_id, version, title, concept_snapshot,
           source_need_ids, source_organization_ids, snapshot_sha256, created_by)
         VALUES ($1,$2,1,$3,$4::jsonb,$5,$6,$7,$8)`,
        [organizationId, candidate.id, title, JSON.stringify(input.concept),
          uniqueNeedIds, originatorOrganizationIds, snapshotHash, principalId]
      );
      for (const originatorId of originatorOrganizationIds) {
        await client.query(
          `INSERT INTO funding_program_concept_originators
            (candidate_owner_organization_id, concept_id, originator_organization_id)
           VALUES ($1,$2,$3)`,
          [organizationId, candidate.id, originatorId]
        );
      }
      await appendAuditEvent(client, {
        organizationId, principalId, action: "opportunity_candidate.created",
        resourceType: "funding_program_concept", resourceId: candidate.id, requestId,
        payload: {
          version: 1, sourceNeedCount: uniqueNeedIds.length,
          originatorCount: originatorOrganizationIds.length,
          snapshotSha256: snapshotHash, lifecycleState: "awaiting_consent"
        }
      });
      const summary = await client.query(
        "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,1)",
        [organizationId, candidate.id]
      );
      return {
        ...candidate, source_organization_ids: originatorOrganizationIds,
        snapshot_sha256: snapshotHash, approvalSummary: summary.rows[0],
        readyForPartnerOutreach: false, replayed: false
      };
    });
  }

  async reviseFundingProgramConcept(principalId, organizationId, candidateId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || typeof input.title !== "string" || input.title.trim().length < 8 || input.title.trim().length > 240
      || !input.concept || typeof input.concept !== "object" || Array.isArray(input.concept)) {
      throw new TypeError("A candidate version, title, and structured concept object are required");
    }
    const title = input.title.trim();
    const conceptJson = canonicalJson(input.concept);
    if (Buffer.byteLength(conceptJson, "utf8") > 50_000) {
      throw new TypeError("Concept snapshot exceeds 50 KB");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({
      candidateId, expectedVersion: input.expectedVersion, title, concept: input.concept
    })).digest("hex");

    return this.withTenant(principalId, organizationId, "write", async client => {
      const current = await client.query(
        `SELECT r.source_need_ids, r.source_organization_ids
           FROM funding_program_concept_revisions r
          WHERE r.organization_id = $1 AND r.concept_id = $2 AND r.version = $3`,
        [organizationId, candidateId, input.expectedVersion]
      );
      if (!current.rows[0]) {
        const error = new Error("candidate_revision_not_found");
        error.code = "CANDIDATE_REVISION_NOT_FOUND";
        throw error;
      }
      const sourceNeedIds = [...current.rows[0].source_need_ids].sort();
      const sourceOrganizationIds = [...current.rows[0].source_organization_ids].sort();
      const nextVersion = input.expectedVersion + 1;
      const snapshot = {
        title, concept: input.concept, sourceNeedIds,
        sourceOrganizationIds, version: nextVersion
      };
      const snapshotSha256 = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const result = await client.query(
        `SELECT * FROM revise_funding_program_concept(
          $1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9
        )`,
        [organizationId, candidateId, input.expectedVersion, title,
          JSON.stringify(input.concept), snapshotSha256, idempotencyKey,
          fingerprint, requestId]
      );
      const revision = result.rows[0];
      if (!revision.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId, action: "opportunity_candidate.revised",
          resourceType: "funding_program_concept", resourceId: candidateId, requestId,
          payload: {
            previousVersion: input.expectedVersion,
            version: revision.revision_version,
            snapshotSha256: revision.snapshot_sha256,
            sourceNeedSetChanged: false,
            lifecycleState: "awaiting_consent"
          }
        });
      }
      const [candidate, summary] = await Promise.all([
        client.query(
          `SELECT c.id, r.title, r.concept_snapshot AS concept, r.source_need_ids,
                  c.lifecycle_state, r.version, c.created_at, c.updated_at
             FROM funding_program_concept_revisions r
             JOIN funding_program_concepts c
               ON c.organization_id = r.organization_id AND c.id = r.concept_id
            WHERE r.organization_id = $1 AND r.concept_id = $2 AND r.id = $3`,
          [organizationId, candidateId, revision.revision_id]
        ),
        client.query(
          "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
          [organizationId, candidateId, revision.revision_version]
        )
      ]);
      const approvalSummary = summary.rows[0];
      return {
        ...candidate.rows[0],
        revisionId: revision.revision_id,
        snapshot_sha256: revision.snapshot_sha256,
        approvalSummary,
        readyForPartnerOutreach: candidate.rows[0].lifecycle_state === "approved"
          && candidate.rows[0].version === revision.revision_version
          && approvalSummary.total_originators > 0
          && approvalSummary.approved_originators === approvalSummary.total_originators
          && approvalSummary.source_access_valid === true,
        replayed: revision.replayed
      };
    });
  }


  async createFundingProgramConceptSourceAmendment(principalId, organizationId, candidateId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || typeof input.baseSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.baseSnapshotSha256)
      || !Array.isArray(input.sourceNeedIds) || input.sourceNeedIds.length < 2 || input.sourceNeedIds.length > 30
      || typeof input.reason !== "string" || input.reason.trim().length < 20 || input.reason.trim().length > 2000) {
      throw new TypeError("A base revision, 2 to 30 source needs, and a 20 to 2,000 character reason are required");
    }
    const sourceNeedIds = input.sourceNeedIds.map(id => {
      assertUuid(id, "source need");
      return id.toLowerCase();
    }).sort();
    if (new Set(sourceNeedIds).size !== sourceNeedIds.length) throw new TypeError("Source need IDs must be unique");
    const reason = input.reason.normalize("NFKC").trim();
    const request = {
      candidateId, expectedVersion: input.expectedVersion,
      baseSnapshotSha256: input.baseSnapshotSha256, sourceNeedIds, reason
    };
    const fingerprint = createHash("sha256").update(canonicalJson(request)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query(
        "SELECT id, concept_id, base_version, base_snapshot_sha256, " +
        "proposed_source_need_ids, proposed_source_organization_ids, reason, " +
        "snapshot_sha256, revision_snapshot_sha256, status, request_fingerprint " +
        "FROM funding_program_concept_source_amendments " +
        "WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        const saved = prior.rows[0];
        if (saved.concept_id !== candidateId || saved.request_fingerprint !== fingerprint) {
          const error = new Error("candidate_source_amendment_idempotency_key_reused");
          error.code = "CANDIDATE_SOURCE_AMENDMENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return {
          id: saved.id, candidateId, baseVersion: saved.base_version,
          baseSnapshotSha256: saved.base_snapshot_sha256,
          sourceNeedIds: saved.proposed_source_need_ids,
          sourceOrganizationIds: saved.proposed_source_organization_ids,
          reason: saved.reason, snapshotSha256: saved.snapshot_sha256,
          revisionSnapshotSha256: saved.revision_snapshot_sha256,
          status: saved.status, approvalSummary: null, replayed: true
        };
      }

      const context = await client.query(
        "SELECT * FROM get_funding_program_concept_source_amendment_context($1,$2,$3,$4,$5::uuid[])",
        [organizationId, candidateId, input.expectedVersion, input.baseSnapshotSha256, sourceNeedIds]
      );
      if (!context.rows[0]) {
        const error = new Error("candidate_source_amendment_base_not_found");
        error.code = "CANDIDATE_SOURCE_AMENDMENT_BASE_NOT_FOUND";
        throw error;
      }
      const base = context.rows[0];
      const amendment = createSourceSetAmendmentSnapshot({
        expectedVersion: input.expectedVersion,
        baseSnapshotSha256: input.baseSnapshotSha256,
        sourceNeedIds,
        reason
      }, {
        conceptId: candidateId,
        version: base.current_version,
        snapshotSha256: base.current_snapshot_sha256,
        title: base.current_title,
        concept: base.current_concept_snapshot,
        sourceNeedIds: base.current_source_need_ids,
        persistedSourceNeedOrganizations: base.source_need_organizations
      });
      const result = await client.query(
        "SELECT * FROM create_funding_program_concept_source_amendment($1,$2,$3,$4,$5::uuid[],$6::uuid[],$7,$8,$9,$10,$11,$12)",
        [organizationId, candidateId, input.expectedVersion, input.baseSnapshotSha256,
          sourceNeedIds, amendment.requiredApproverOrganizationIds, reason,
          amendment.snapshotSha256, amendment.revisionSnapshotSha256,
          idempotencyKey, fingerprint, requestId]
      );
      const saved = result.rows[0];
      if (!saved.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId, action: "opportunity_candidate.source_amendment.proposed",
          resourceType: "funding_program_concept_source_amendment",
          resourceId: saved.amendment_id, requestId,
          payload: {
            candidateId, baseVersion: input.expectedVersion,
            proposedSourceNeedCount: sourceNeedIds.length,
            proposedOriginatorCount: amendment.requiredApproverOrganizationIds.length,
            addedNeedIds: amendment.addedNeedIds,
            removedNeedIds: amendment.removedNeedIds,
            addedOriginatorIds: amendment.addedOriginatorIds,
            removedOriginatorIds: amendment.removedOriginatorIds,
            snapshotSha256: saved.snapshot_sha256,
            revisionSnapshotSha256: saved.revision_snapshot_sha256
          }
        });
      }
      const approvalSummary = summarizeSourceSetAmendmentApprovals({
        snapshotSha256: saved.snapshot_sha256,
        requiredApproverOrganizationIds: saved.proposed_source_organization_ids
      }, []);
      return {
        id: saved.amendment_id, candidateId,
        baseVersion: input.expectedVersion,
        baseSnapshotSha256: input.baseSnapshotSha256,
        sourceNeedIds,
        sourceOrganizationIds: saved.proposed_source_organization_ids,
        reason,
        snapshotSha256: saved.snapshot_sha256,
        revisionSnapshotSha256: saved.revision_snapshot_sha256,
        status: saved.amendment_status,
        addedNeedIds: amendment.addedNeedIds,
        removedNeedIds: amendment.removedNeedIds,
        addedOriginatorIds: amendment.addedOriginatorIds,
        removedOriginatorIds: amendment.removedOriginatorIds,
        approvalSummary, replayed: saved.replayed
      };
    });
  }

  async listFundingProgramConceptSourceAmendments(principalId, organizationId, candidateId, { limit = 50 } = {}) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const proposals = await client.query(
        "SELECT id, candidate_owner_organization_id, concept_id, base_version, " +
        "base_snapshot_sha256, proposed_source_need_ids, proposed_source_organization_ids, " +
        "reason, snapshot_sha256, revision_snapshot_sha256, status, created_by, created_at, updated_at " +
        "FROM funding_program_concept_source_amendments " +
        "WHERE concept_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
        [candidateId, safeLimit]
      );
      if (proposals.rows.length === 0) return { data: [], count: 0, limit: safeLimit };
      const amendmentIds = proposals.rows.map(row => row.id);
      const eventResult = await client.query(
        "SELECT id, amendment_id, snapshot_sha256, organization_id, actor_principal_id, action, created_at " +
        "FROM funding_program_concept_source_amendment_events " +
        "WHERE amendment_id = ANY($1::uuid[]) ORDER BY amendment_id, organization_id, created_at, id",
        [amendmentIds]
      );
      const eventsByAmendment = new Map();
      for (const event of eventResult.rows) {
        const key = event.amendment_id;
        if (!eventsByAmendment.has(key)) eventsByAmendment.set(key, []);
        eventsByAmendment.get(key).push({
          id: event.id,
          snapshotSha256: event.snapshot_sha256,
          organizationId: event.organization_id,
          actorPrincipalId: event.actor_principal_id,
          action: event.action,
          createdAt: event.created_at
        });
      }
      const data = proposals.rows.map(row => {
        const events = eventsByAmendment.get(row.id) ?? [];
        const requiredApproverOrganizationIds = row.proposed_source_organization_ids;
        const approvalSummary = row.candidate_owner_organization_id === organizationId
          ? summarizeSourceSetAmendmentApprovals({
            snapshotSha256: row.snapshot_sha256,
            requiredApproverOrganizationIds
          }, events)
          : null;
        return {
          id: row.id,
          candidateId: row.concept_id,
          baseVersion: row.base_version,
          baseSnapshotSha256: row.base_snapshot_sha256,
          sourceNeedIds: row.proposed_source_need_ids,
          sourceOrganizationIds: requiredApproverOrganizationIds,
          reason: row.reason,
          snapshotSha256: row.snapshot_sha256,
          revisionSnapshotSha256: row.revision_snapshot_sha256,
          status: row.status,
          createdBy: row.created_by,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          decisions: events,
          approvalSummary
        };
      });
      return { data, count: data.length, limit: safeLimit };
    });
  }

  async recordFundingProgramConceptSourceAmendmentDecision(principalId, organizationId, candidateId, amendmentId, input, idempotencyKey, requestId = null) {
    assertUuid(candidateId, "candidate");
    candidateId = candidateId.toLowerCase();
    assertUuid(amendmentId, "source amendment");
    amendmentId = amendmentId.toLowerCase();
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || typeof input.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.snapshotSha256)
      || !["approved", "rejected", "revoked"].includes(input.action)) {
      throw new TypeError("A proposal snapshot hash and supported decision are required");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({
      amendmentId, snapshotSha256: input.snapshotSha256, action: input.action
    })).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const proposal = await client.query(
        "SELECT id FROM funding_program_concept_source_amendments WHERE id = $1 AND concept_id = $2",
        [amendmentId, candidateId]
      );
      if (!proposal.rows[0]) {
        const error = new Error("candidate_source_amendment_not_found");
        error.code = "CANDIDATE_SOURCE_AMENDMENT_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        "SELECT * FROM record_funding_program_concept_source_amendment_decision($1,$2,$3,$4,$5,$6)",
        [amendmentId, input.snapshotSha256, input.action, idempotencyKey, fingerprint, requestId]
      );
      const decision = result.rows[0];
      if (!decision.replayed) {
        await appendAuditEvent(client, {
          organizationId, principalId,
          action: "opportunity_candidate.source_amendment." + (decision.amendment_status === "superseded" ? "superseded" : input.action),
          resourceType: "funding_program_concept_source_amendment",
          resourceId: amendmentId, requestId,
          payload: {
            amendmentId, snapshotSha256: input.snapshotSha256,
            eventId: decision.event_id, status: decision.amendment_status,
            allApproversApproved: decision.all_approvers_approved,
            revisionId: decision.revision_id,
            revisionVersion: decision.revision_version,
            revisionSnapshotSha256: decision.revision_snapshot_sha256
          }
        });
      }
      return decision;
    });
  }

  async listFundingProgramConcepts(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [page, total] = await Promise.all([
        client.query(
          `SELECT c.id, c.title, c.concept, c.source_need_ids, c.lifecycle_state,
                  c.version, c.created_at, c.updated_at, r.snapshot_sha256,
                  r.source_organization_ids, approval.total_originators,
                  approval.approved_originators, approval.pending_originators,
                  approval.source_access_valid, approval.approvals
             FROM funding_program_concepts c
             JOIN funding_program_concept_revisions r
               ON r.organization_id = c.organization_id AND r.concept_id = c.id
              AND r.version = c.version
             CROSS JOIN LATERAL get_funding_program_concept_approval_summary(
               c.organization_id, c.id, c.version
             ) approval
            WHERE c.organization_id = $1
            ORDER BY c.updated_at DESC, c.id ASC LIMIT $2 OFFSET $3`,
          [organizationId, safeLimit, safeOffset]
        ),
        client.query("SELECT count(*)::int AS count FROM funding_program_concepts WHERE organization_id = $1", [organizationId])
      ]);
      const data = page.rows.map(candidate => ({
        ...candidate,
        approvalSummary: {
          total_originators: candidate.total_originators,
          approved_originators: candidate.approved_originators,
          pending_originators: candidate.pending_originators,
          source_access_valid: candidate.source_access_valid,
          approvals: candidate.approvals
        },
        readyForPartnerOutreach: candidate.total_originators > 0
          && candidate.approved_originators === candidate.total_originators
          && candidate.source_access_valid === true
      }));
      const count = total.rows[0]?.count ?? 0;
      return { data, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + data.length < count };
    });
  }

  async recordFundingProgramConceptApproval(principalId, originatorOrganizationId, input, idempotencyKey, requestId = null) {
    assertUuid(input?.candidateOwnerOrganizationId, "candidate owner organization");
    assertUuid(input?.conceptId, "candidate");
    assertUuid(idempotencyKey, "idempotency key");
    if (!Number.isSafeInteger(input.version) || input.version < 1
      || typeof input.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.snapshotSha256)
      || !["approved", "revoked"].includes(input.action)) {
      throw new TypeError("A valid candidate version, snapshot hash, and approval action are required");
    }
    const payload = {
      candidateOwnerOrganizationId: input.candidateOwnerOrganizationId,
      conceptId: input.conceptId, version: input.version,
      snapshotSha256: input.snapshotSha256, action: input.action
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, originatorOrganizationId, "administer", async client => {
      const result = await client.query(
        `SELECT * FROM record_funding_program_concept_approval(
          $1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.candidateOwnerOrganizationId, input.conceptId, input.version,
          input.snapshotSha256, input.action, idempotencyKey, fingerprint, requestId]
      );
      const event = result.rows[0];
      if (!event.replayed) {
        await appendAuditEvent(client, {
          organizationId: originatorOrganizationId, principalId,
          action: `opportunity_candidate.originator_${input.action}`,
          resourceType: "funding_program_concept", resourceId: input.conceptId, requestId,
          payload: {
            candidateOwnerOrganizationId: input.candidateOwnerOrganizationId,
            version: input.version, snapshotSha256: input.snapshotSha256,
            approvalEventId: event.event_id, allOriginatorsApproved: event.all_originators_approved
          }
        });
      }
      return event;
    });
  }

  async createOpportunityPartnerInvitation(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(input?.candidateId, "candidate");
    assertUuid(input?.partnerOrganizationId, "partner organization");
    assertUuid(idempotencyKey, "idempotency key");
    const expiresAt = Date.parse(input?.expiresAt);
    const now = Date.now();
    if (!input.scopeSnapshot || typeof input.scopeSnapshot !== "object" || Array.isArray(input.scopeSnapshot)
      || Buffer.byteLength(canonicalJson(input.scopeSnapshot), "utf8") > 20_000
      || !input.dueDiligenceSnapshot || typeof input.dueDiligenceSnapshot !== "object" || Array.isArray(input.dueDiligenceSnapshot)
      || Buffer.byteLength(canonicalJson(input.dueDiligenceSnapshot), "utf8") > 30_000
      || typeof input.message !== "string" || input.message.trim().length < 20 || input.message.length > 2_000
      || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 30 * 24 * 60 * 60 * 1000) {
      throw new TypeError("A bounded scope, due-diligence snapshot, message, and expiry within 30 days are required");
    }
    const payload = {
      candidateId: input.candidateId, partnerOrganizationId: input.partnerOrganizationId,
      scopeSnapshot: input.scopeSnapshot, dueDiligenceSnapshot: input.dueDiligenceSnapshot,
      message: input.message.trim(), expiresAt: new Date(expiresAt).toISOString()
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    const invitationId = randomUUID();
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation:${organizationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM opportunity_partner_invitations WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("opportunity_partner_invitation_idempotency_key_reused");
          error.code = "OPPORTUNITY_PARTNER_INVITATION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerInvitation(client, prior.rows[0].id, true);
      }

      const candidate = await client.query(
        `SELECT c.id, c.version, c.lifecycle_state, r.snapshot_sha256,
                approval.total_originators, approval.approved_originators,
                approval.source_access_valid
           FROM funding_program_concepts c
           JOIN funding_program_concept_revisions r
             ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
           CROSS JOIN LATERAL get_funding_program_concept_approval_summary(c.organization_id,c.id,c.version) approval
          WHERE c.organization_id = $1 AND c.id = $2`,
        [organizationId, input.candidateId]
      );
      const row = candidate.rows[0];
      if (!row || row.lifecycle_state !== "approved" || row.total_originators < 1
        || row.total_originators !== row.approved_originators || row.source_access_valid !== true) {
        const error = new Error("opportunity_candidate_not_ready_for_partner_outreach");
        error.code = "OPPORTUNITY_CANDIDATE_NOT_READY_FOR_PARTNER_OUTREACH";
        throw error;
      }
      if (input.partnerOrganizationId === organizationId) throw new TypeError("A partner invitation must target another organization");
      const profile = await client.query(
        `SELECT organization_id, public_name, website_url, sectors, geographies,
                capabilities, verification_status, updated_at::text AS profile_updated_at
           FROM partner_directory_public WHERE organization_id = $1 AND verification_status = 'verified'`,
        [input.partnerOrganizationId]
      );
      if (!profile.rows[0]) {
        const error = new Error("partner_profile_not_verified_and_discoverable");
        error.code = "OPPORTUNITY_PARTNER_NOT_DISCOVERABLE";
        throw error;
      }
      const activeConflict = await client.query(
        `SELECT disposition FROM partner_conflict_disclosure_events
          WHERE organization_id = $1 AND counterparty_organization_id = $2
            AND (valid_until IS NULL OR valid_until > now())
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [organizationId, input.partnerOrganizationId]
      );
      const conflictDisposition = activeConflict.rows[0]?.disposition;
      if (conflictDisposition === "declared" || conflictDisposition === "recused"
        || (conflictDisposition === "mitigated"
          && (input.dueDiligenceSnapshot.conflictReview !== "mitigated"
            || typeof input.dueDiligenceSnapshot.mitigationPlan !== "string"
            || input.dueDiligenceSnapshot.mitigationPlan.trim().length < 20))) {
        const error = new Error("partner_invitation_conflict_review_required");
        error.code = "OPPORTUNITY_PARTNER_CONFLICT_REVIEW_REQUIRED";
        throw error;
      }
      const ownerConflictReview = input.dueDiligenceSnapshot.conflictReview;
      if (!["no_known_conflict", "mitigated"].includes(ownerConflictReview)
        || (ownerConflictReview === "mitigated"
          && (typeof input.dueDiligenceSnapshot.mitigationPlan !== "string"
            || input.dueDiligenceSnapshot.mitigationPlan.trim().length < 20
            || input.dueDiligenceSnapshot.mitigationPlan.length > 2_000))) {
        throw new TypeError("Originator due diligence must include a conflict declaration and mitigation plan when applicable");
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-candidate-partner:${input.candidateId}:${input.partnerOrganizationId}`
      ]);
      const activeInvitation = await client.query(
        `SELECT i.id FROM opportunity_partner_invitations i
          JOIN LATERAL (
            SELECT action FROM opportunity_partner_invitation_events
             WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
          ) latest ON true
         WHERE i.candidate_owner_organization_id = $1 AND i.candidate_id = $2
           AND i.partner_organization_id = $3
           AND ((latest.action = 'accepted' OR latest.action = 'sent') AND i.expires_at > now())
         LIMIT 1`,
        [organizationId, input.candidateId, input.partnerOrganizationId]
      );
      if (activeInvitation.rows[0]) {
        const error = new Error("opportunity_partner_invitation_already_active");
        error.code = "OPPORTUNITY_PARTNER_INVITATION_ALREADY_ACTIVE";
        throw error;
      }
      const profileFingerprint = createHash("sha256").update(canonicalJson(profile.rows[0])).digest("hex");
      await client.query(
        `INSERT INTO opportunity_partner_invitations
          (id, candidate_owner_organization_id, candidate_id, candidate_version,
           candidate_snapshot_sha256, partner_organization_id, partner_profile_fingerprint, partner_profile_updated_at,
           scope_snapshot, due_diligence_snapshot, invitation_message, expires_at,
           invited_by, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
        [invitationId, organizationId, input.candidateId, row.version, row.snapshot_sha256,
          input.partnerOrganizationId, profileFingerprint, profile.rows[0].profile_updated_at,
          JSON.stringify(input.scopeSnapshot), JSON.stringify(input.dueDiligenceSnapshot),
          payload.message, payload.expiresAt, principalId, idempotencyKey, fingerprint, requestId]
      );
      await client.query(
        `INSERT INTO opportunity_partner_invitation_events
          (invitation_id, actor_organization_id, actor_principal_id, action,
           idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,'sent',$4,$5,$6)`,
        [invitationId, organizationId, principalId, randomUUID(), fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "opportunity_candidate.partner_invitation_sent",
        resourceType: "opportunity_partner_invitation", resourceId: invitationId, requestId,
        payload: { candidateId: input.candidateId, candidateVersion: row.version,
          partnerOrganizationId: input.partnerOrganizationId, expiresAt: payload.expiresAt,
          partnerProfileFingerprint: profileFingerprint }
      });
      return this.getOpportunityPartnerInvitation(client, invitationId, false);
    });
  }

  async getOpportunityPartnerInvitation(client, invitationId, replayed = false) {
    const result = await client.query(
      `SELECT i.id, i.candidate_owner_organization_id, i.candidate_id,
              i.candidate_version, i.candidate_snapshot_sha256,
              i.partner_organization_id, i.partner_profile_fingerprint,
              i.partner_profile_updated_at, i.invited_by,
              i.scope_snapshot, i.due_diligence_snapshot, i.invitation_message,
              i.expires_at, i.created_at, latest.action AS latest_action,
              latest.response_snapshot, latest.created_at AS latest_event_at,
              CASE WHEN latest.action = 'sent' AND i.expires_at <= now() THEN 'expired'
                   WHEN latest.action = 'sent' THEN 'awaiting_partner_response'
                   WHEN latest.action = 'accepted' AND i.expires_at <= now() THEN 'expired_pending_owner_confirmation'
                   WHEN latest.action = 'accepted' THEN 'awaiting_owner_confirmation'
                   ELSE latest.action END AS status
         FROM opportunity_partner_invitations i
         LEFT JOIN LATERAL (
           SELECT action, response_snapshot, created_at FROM opportunity_partner_invitation_events
            WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
        WHERE i.id = $1
          AND (i.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
            OR i.partner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
            OR current_setting('app.organization_id', true) IS NULL)`,
      [invitationId]
    );
    return result.rows[0] ? { ...result.rows[0], replayed } : null;
  }

  async listOpportunityPartnerInvitations(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT i.id, i.candidate_owner_organization_id, i.candidate_id,
                i.candidate_version, i.candidate_snapshot_sha256,
                i.partner_organization_id, i.partner_profile_fingerprint,
                i.scope_snapshot, i.due_diligence_snapshot, i.invitation_message,
                i.expires_at, i.created_at, latest.action AS latest_action,
                latest.response_snapshot,
                CASE WHEN latest.action = 'sent' AND i.expires_at <= now() THEN 'expired'
                     WHEN latest.action = 'sent' THEN 'awaiting_partner_response'
                     WHEN latest.action = 'accepted' AND i.expires_at <= now() THEN 'expired_pending_owner_confirmation'
                     WHEN latest.action = 'accepted' THEN 'awaiting_owner_confirmation'
                     ELSE latest.action END AS status
           FROM opportunity_partner_invitations i
           LEFT JOIN LATERAL (
             SELECT action, response_snapshot FROM opportunity_partner_invitation_events
              WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE i.candidate_owner_organization_id = $1 OR i.partner_organization_id = $1
          ORDER BY i.created_at DESC, i.id LIMIT $2 OFFSET $3`,
        [organizationId, safeLimit, safeOffset]
      );
      return { data: result.rows, limit: safeLimit, offset: safeOffset };
    });
  }

  async transitionOpportunityPartnerInvitation(principalId, organizationId, invitationId, action, input, idempotencyKey, requestId = null) {
    assertUuid(invitationId, "partner invitation");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["accepted", "declined", "confirmed", "withdrawn"].includes(action)) {
      throw new TypeError("Unsupported partner invitation transition");
    }
    const responseSnapshot = input?.responseSnapshot && typeof input.responseSnapshot === "object"
      && !Array.isArray(input.responseSnapshot) ? input.responseSnapshot : {};
    const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
    if (reason !== null && (reason.length < 3 || reason.length > 1000)) {
      throw new TypeError("Invitation transition reason must be 3–1000 characters");
    }
    if (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(responseSnapshot.conflictStatus)
      || (responseSnapshot.conflictStatus === "mitigated"
        && (typeof responseSnapshot.mitigationPlan !== "string" || responseSnapshot.mitigationPlan.trim().length < 20
          || responseSnapshot.mitigationPlan.length > 2000)))) {
      throw new TypeError("Partner acceptance requires an explicit conflict declaration and, when mitigated, a mitigation plan");
    }
    const payload = { invitationId, action, reason, responseSnapshot };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation-transition:${invitationId}:${idempotencyKey}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM opportunity_partner_invitation_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("opportunity_partner_invitation_idempotency_key_reused");
          error.code = "OPPORTUNITY_PARTNER_INVITATION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerInvitation(client, invitationId, true);
      }
      const result = await client.query(
        `INSERT INTO opportunity_partner_invitation_events
          (invitation_id, actor_organization_id, actor_principal_id, action,
           reason, response_snapshot, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
         RETURNING id, action, created_at`,
        [invitationId, organizationId, principalId, action, reason,
          JSON.stringify(responseSnapshot), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `opportunity_partner_invitation.${action}`,
        resourceType: "opportunity_partner_invitation", resourceId: invitationId, requestId,
        payload: { eventId: result.rows[0].id, reason,
          conflictStatus: responseSnapshot.conflictStatus ?? null }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async createOpportunityPartnerScopeProposal(principalId, organizationId, invitationId, input, idempotencyKey, requestId = null) {
    assertUuid(invitationId, "partner invitation");
    assertUuid(idempotencyKey, "idempotency key");
    const expiresAt = Date.parse(input?.expiresAt);
    if (!input || !input.scopeSnapshot || typeof input.scopeSnapshot !== "object"
      || Array.isArray(input.scopeSnapshot)
      || Buffer.byteLength(canonicalJson(input.scopeSnapshot), "utf8") > 20_000
      || typeof input.rationale !== "string" || input.rationale.trim().length < 20
      || input.rationale.trim().length > 2_000
      || !Number.isFinite(expiresAt)) {
      throw new TypeError("A bounded scope object, rationale, and valid proposal expiry are required");
    }
    const payload = {
      invitationId, scopeSnapshot: input.scopeSnapshot,
      rationale: input.rationale.trim(), expiresAt: new Date(expiresAt).toISOString()
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation:${invitationId}`
      ]);
      const prior = await client.query(
        `SELECT p.id, p.request_fingerprint
           FROM opportunity_partner_scope_proposals p
          WHERE p.idempotency_key = $1
          UNION ALL
         SELECT e.proposal_id AS id, e.request_fingerprint
           FROM opportunity_partner_scope_proposal_events e
          WHERE e.idempotency_key = $1
          LIMIT 1`,
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("partner_scope_proposal_idempotency_key_reused");
          error.code = "PARTNER_SCOPE_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerScopeProposal(client, prior.rows[0].id, true);
      }
      const invitation = await this.getOpportunityPartnerInvitation(client, invitationId);
      if (!invitation) {
        const error = new Error("partner_invitation_not_found");
        error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
        throw error;
      }
      if (!["confirmed"].includes(invitation.latest_action)) {
        const error = new Error("partner_scope_negotiation_not_confirmed");
        error.code = "PARTNER_SCOPE_NEGOTIATION_NOT_ACTIVE";
        throw error;
      }
      const latestProposal = await client.query(
        `SELECT p.id, p.proposer_organization_id, latest.action, latest.actor_organization_id
           FROM opportunity_partner_scope_proposals p
           LEFT JOIN LATERAL (
             SELECT action, actor_organization_id FROM opportunity_partner_scope_proposal_events
              WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE p.invitation_id = $1
          ORDER BY p.proposal_version DESC LIMIT 1`,
        [invitationId]
      );
      if (latestProposal.rows[0]) {
        if (latestProposal.rows[0].action !== "countered"
          || latestProposal.rows[0].actor_organization_id !== organizationId) {
          const error = new Error("partner_scope_counterproposal_required");
          error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
          throw error;
        }
      }
      const versionResult = await client.query(
        "SELECT COALESCE(max(proposal_version), 0)::int + 1 AS next_version FROM opportunity_partner_scope_proposals WHERE invitation_id = $1",
        [invitationId]
      );
      const proposalVersion = versionResult.rows[0].next_version;
      const proposalId = randomUUID();
      const proposal = await client.query(
        `INSERT INTO opportunity_partner_scope_proposals
          (id, invitation_id, proposal_version, proposer_organization_id,
           proposer_principal_id, scope_snapshot, rationale, expires_at,
           idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
         RETURNING *`,
        [proposalId, invitationId, proposalVersion, organizationId, principalId,
          JSON.stringify(input.scopeSnapshot), payload.rationale, payload.expiresAt,
          idempotencyKey, fingerprint, requestId]
      );
      await client.query(
        `INSERT INTO opportunity_partner_scope_proposal_events
          (proposal_id, invitation_id, actor_organization_id, actor_principal_id,
           action, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,'submitted',$5,$6,$7)`,
        [proposalId, invitationId, organizationId, principalId, randomUUID(), fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "opportunity_partner_scope.proposal_submitted",
        resourceType: "opportunity_partner_scope_proposal", resourceId: proposalId, requestId,
        payload: { invitationId, proposalVersion, expiresAt: payload.expiresAt }
      });
      return this.getOpportunityPartnerScopeProposal(client, proposal.rows[0].id, false);
    });
  }

  async transitionOpportunityPartnerScopeProposal(principalId, organizationId, proposalId, action, input, idempotencyKey, requestId = null) {
    assertUuid(proposalId, "partner scope proposal");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["countered", "accepted", "declined", "withdrawn"].includes(action)) {
      throw new TypeError("Unsupported partner scope proposal transition");
    }
    const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
    const responseSnapshot = input?.responseSnapshot && typeof input.responseSnapshot === "object"
      && !Array.isArray(input.responseSnapshot) ? input.responseSnapshot : {};
    if (reason !== null && (reason.length < 3 || reason.length > 1_000)) {
      throw new TypeError("Proposal transition reason must be between 3 and 1,000 characters");
    }
    if (action === "accepted" && (!["no_known_conflict", "mitigated"].includes(responseSnapshot.conflictStatus)
      || (responseSnapshot.conflictStatus === "mitigated"
        && (typeof responseSnapshot.mitigationPlan !== "string"
          || responseSnapshot.mitigationPlan.trim().length < 20
          || responseSnapshot.mitigationPlan.length > 2_000)))) {
      throw new TypeError("Proposal acceptance requires an explicit conflict declaration");
    }
    const payload = { proposalId, action, reason, responseSnapshot };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const proposalResult = await client.query(
        "SELECT id, invitation_id, proposal_version, proposer_organization_id FROM opportunity_partner_scope_proposals WHERE id = $1",
        [proposalId]
      );
      const proposal = proposalResult.rows[0];
      if (!proposal) {
        const error = new Error("partner_scope_proposal_not_found");
        error.code = "PARTNER_SCOPE_PROPOSAL_NOT_FOUND";
        throw error;
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation:${proposal.invitation_id}`
      ]);
      const invitationState = await this.getOpportunityPartnerInvitation(client, proposal.invitation_id);
      if (!invitationState || invitationState.latest_action !== "confirmed"
        || new Date(invitationState.expires_at).getTime() <= Date.now()) {
        const error = new Error("partner_scope_negotiation_not_active");
        error.code = "PARTNER_SCOPE_NEGOTIATION_NOT_ACTIVE";
        throw error;
      }
      const [previousOrg, previousActor] = await Promise.all([
        client.query("SELECT current_setting('app.organization_id', true) AS value"),
        client.query("SELECT current_setting('app.principal_id', true) AS value")
      ]);
      let state;
      try {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          invitationState.candidate_owner_organization_id, invitationState.invited_by
        ]);
        const candidateState = await client.query(
          `SELECT c.lifecycle_state, c.version,
                  p.verification_status, p.updated_at::text AS profile_updated_at,
                  i.partner_profile_updated_at, i.candidate_owner_organization_id,
                  i.candidate_id, i.candidate_version, i.invited_by
             FROM opportunity_partner_invitations i
             JOIN funding_program_concepts c ON c.organization_id = i.candidate_owner_organization_id AND c.id = i.candidate_id
             JOIN partner_directory_public p ON p.organization_id = i.partner_organization_id
            WHERE i.id = $1`,
          [proposal.invitation_id]
        );
        state = candidateState.rows[0];
      } finally {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
        ]);
      }
      if (!state || state.lifecycle_state !== "approved" || state.version !== state.candidate_version
        || state.verification_status !== "verified" || state.profile_updated_at !== state.partner_profile_updated_at) {
        const error = new Error("partner_scope_candidate_or_partner_snapshot_stale");
        error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
        throw error;
      }
      let approval;
      try {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          state.candidate_owner_organization_id, state.invited_by
        ]);
        approval = await client.query(
          "SELECT * FROM get_funding_program_concept_approval_summary($1,$2,$3)",
          [state.candidate_owner_organization_id, state.candidate_id, state.candidate_version]
        );
      } finally {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
        ]);
      }
      if (!approval.rows[0] || approval.rows[0].total_originators < 1
        || approval.rows[0].total_originators !== approval.rows[0].approved_originators
        || approval.rows[0].source_access_valid !== true) {
        const error = new Error("partner_scope_candidate_source_access_stale");
        error.code = "PARTNER_SCOPE_PRECONDITION_CONFLICT";
        throw error;
      }
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM opportunity_partner_scope_proposal_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("partner_scope_proposal_idempotency_key_reused");
          error.code = "PARTNER_SCOPE_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerScopeProposal(client, proposalId, true);
      }
      const result = await client.query(
        `INSERT INTO opportunity_partner_scope_proposal_events
          (proposal_id, invitation_id, actor_organization_id, actor_principal_id,
           action, reason, response_snapshot, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
         RETURNING id, action, created_at`,
        [proposalId, proposal.invitation_id, organizationId, principalId,
          action, reason, JSON.stringify(responseSnapshot), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `opportunity_partner_scope.${action}`,
        resourceType: "opportunity_partner_scope_proposal", resourceId: proposalId, requestId,
        payload: { eventId: result.rows[0].id, invitationId: proposal.invitation_id,
          proposalVersion: proposal.proposal_version, reason,
          conflictStatus: responseSnapshot.conflictStatus ?? null }
      });
      return this.getOpportunityPartnerScopeProposal(client, proposalId, false);
    });
  }

  async getOpportunityPartnerScopeProposal(client, proposalId, replayed = false) {
    const result = await client.query(
      `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
              p.scope_snapshot, p.rationale, p.expires_at, p.created_at,
              latest.action AS latest_action, latest.actor_organization_id AS latest_actor_organization_id,
              latest.reason AS latest_reason, latest.response_snapshot, latest.created_at AS latest_event_at
         FROM opportunity_partner_scope_proposals p
         LEFT JOIN LATERAL (
           SELECT action, actor_organization_id, reason, response_snapshot, created_at
             FROM opportunity_partner_scope_proposal_events
            WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
        WHERE p.id = $1`,
      [proposalId]
    );
    return result.rows[0] ? { ...result.rows[0], replayed } : null;
  }

  async listOpportunityPartnerScopeProposals(principalId, organizationId, invitationId) {
    assertUuid(invitationId, "partner invitation");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const invitation = await this.getOpportunityPartnerInvitation(client, invitationId);
      if (!invitation) {
        const error = new Error("partner_invitation_not_found");
        error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
                p.scope_snapshot, p.rationale, p.expires_at, p.created_at,
                latest.action AS latest_action, latest.actor_organization_id AS latest_actor_organization_id,
                latest.reason AS latest_reason, latest.response_snapshot,
                latest.created_at AS latest_event_at
           FROM opportunity_partner_scope_proposals p
           LEFT JOIN LATERAL (
             SELECT action, actor_organization_id, reason, response_snapshot, created_at
               FROM opportunity_partner_scope_proposal_events
              WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE p.invitation_id = $1
          ORDER BY p.proposal_version ASC`,
        [invitationId]
      );
      return { data: result.rows };
    });
  }

  async createOpportunityPartnerScopeAgreement(principalId, organizationId, input, idempotencyKey, requestId = null) {
    assertUuid(input?.invitationId, "partner invitation");
    assertUuid(input?.proposalId, "accepted scope proposal");
    assertUuid(idempotencyKey, "idempotency key");
    const payload = {
      invitationId: input.invitationId, proposalId: input.proposalId
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation:${input.invitationId}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM opportunity_partner_scope_agreements WHERE candidate_owner_organization_id = $1 AND idempotency_key = $2",
        [organizationId, idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_agreement_idempotency_key_reused");
          error.code = "COALITION_AGREEMENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerScopeAgreement(client, prior.rows[0].id, true);
      }
      const proposal = await client.query(
        `SELECT p.id, p.invitation_id, p.proposal_version, p.proposer_organization_id,
                p.scope_snapshot, p.expires_at, latest.action AS latest_action
           FROM opportunity_partner_scope_proposals p
           LEFT JOIN LATERAL (
             SELECT action FROM opportunity_partner_scope_proposal_events
              WHERE proposal_id = p.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE p.id = $1 AND p.invitation_id = $2`,
        [input.proposalId, input.invitationId]
      );
      if (!proposal.rows[0] || proposal.rows[0].latest_action !== "accepted"
        || new Date(proposal.rows[0].expires_at).getTime() <= Date.now()) {
        const error = new Error("coalition_agreement_requires_accepted_final_scope");
        error.code = "COALITION_AGREEMENT_SCOPE_NOT_ACCEPTED";
        throw error;
      }
      const [invitation, proposalContext] = await Promise.all([
        this.getOpportunityPartnerInvitation(client, input.invitationId),
        client.query(
          `SELECT i.candidate_owner_organization_id, i.partner_organization_id,
                  i.candidate_id, i.candidate_version, i.candidate_snapshot_sha256,
                  i.partner_profile_updated_at, i.expires_at, latest.action AS latest_invitation_action
             FROM opportunity_partner_invitations i
             LEFT JOIN LATERAL (
               SELECT action FROM opportunity_partner_invitation_events
                WHERE invitation_id = i.id ORDER BY created_at DESC, id DESC LIMIT 1
             ) latest ON true
            WHERE i.id = $1 AND (i.candidate_owner_organization_id = $2 OR i.partner_organization_id = $2)`,
          [input.invitationId, organizationId]
        )
      ]);
      const context = proposalContext.rows[0];
      if (!context || !invitation || invitation.latest_action !== "confirmed"
        || context.latest_invitation_action !== "confirmed"
        || new Date(context.expires_at).getTime() <= Date.now()
        || organizationId !== context.candidate_owner_organization_id) {
        const error = new Error("partner_invitation_not_found_or_expired_or_originator_only");
        error.code = "OPPORTUNITY_PARTNER_INVITATION_NOT_FOUND";
        throw error;
      }
      const previousOrg = await client.query("SELECT current_setting('app.organization_id', true) AS value");
      const previousActor = await client.query("SELECT current_setting('app.principal_id', true) AS value");
      let candidateState;
      try {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          context.candidate_owner_organization_id, principalId
        ]);
        candidateState = await client.query(
          `SELECT c.version, c.lifecycle_state, r.snapshot_sha256,
                  approval.total_originators, approval.approved_originators,
                  approval.source_access_valid
             FROM funding_program_concepts c
             JOIN funding_program_concept_revisions r
               ON r.organization_id = c.organization_id AND r.concept_id = c.id AND r.version = c.version
             CROSS JOIN LATERAL get_funding_program_concept_approval_summary(c.organization_id,c.id,c.version) approval
            WHERE c.organization_id = $1 AND c.id = $2`,
          [context.candidate_owner_organization_id, context.candidate_id]
        );
      } finally {
        await client.query("SELECT set_config('app.organization_id',$1,true), set_config('app.principal_id',$2,true)", [
          previousOrg.rows[0]?.value ?? "", previousActor.rows[0]?.value ?? ""
        ]);
      }
      const state = candidateState.rows[0];
      if (!state || state.lifecycle_state !== "approved" || state.version !== context.candidate_version
        || state.snapshot_sha256 !== context.candidate_snapshot_sha256
        || state.total_originators < 1 || state.total_originators !== state.approved_originators
        || state.source_access_valid !== true) {
        const error = new Error("coalition_agreement_candidate_approval_or_source_access_stale");
        error.code = "COALITION_AGREEMENT_PRECONDITION_CONFLICT";
        throw error;
      }
      const agreementId = randomUUID();
      const agreement = await client.query(
        `INSERT INTO opportunity_partner_scope_agreements
          (id, invitation_id, proposal_id, candidate_owner_organization_id, partner_organization_id,
           candidate_id, candidate_version, candidate_snapshot_sha256, scope_snapshot,
           accepted_proposal_version, created_by, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14)
         RETURNING *`,
        [agreementId, input.invitationId, input.proposalId, organizationId,
          context.partner_organization_id, context.candidate_id,
          context.candidate_version, context.candidate_snapshot_sha256,
          JSON.stringify(proposal.rows[0].scope_snapshot), proposal.rows[0].proposal_version,
          principalId, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "opportunity_partner_scope.agreement_created",
        resourceType: "opportunity_partner_scope_agreement", resourceId: agreementId, requestId,
        payload: { invitationId: input.invitationId, proposalId: input.proposalId,
          partnerOrganizationId: invitation.partner_organization_id,
          candidateId: context.candidate_id, candidateVersion: context.candidate_version }
      });
      return { ...(await this.getOpportunityPartnerScopeAgreement(client, agreementId)), created: true };
    });
  }

  async getOpportunityPartnerScopeAgreement(client, agreementId, replayed = false) {
    const result = await client.query(
      `SELECT a.*,
              (SELECT count(DISTINCT e.actor_organization_id)::int
                 FROM opportunity_partner_scope_agreement_events e
                WHERE e.agreement_id = a.id
                  AND e.action IN ('originator_approved','partner_approved')) AS approved_parties,
              (SELECT count(*)::int FROM opportunity_partner_scope_agreement_events e
                WHERE e.agreement_id = a.id AND e.action = 'revoked') AS revocation_events
         FROM opportunity_partner_scope_agreements a WHERE a.id = $1`,
      [agreementId]
    );
    return result.rows[0] ? { ...result.rows[0], replayed } : null;
  }

  async transitionOpportunityPartnerScopeAgreement(principalId, organizationId, agreementId, action, input, idempotencyKey, requestId = null) {
    assertUuid(agreementId, "coalition scope agreement");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["originator_approved", "partner_approved", "revoked"].includes(action)) {
      throw new TypeError("Unsupported coalition scope agreement transition");
    }
    const reason = typeof input?.reason === "string" ? input.reason.trim() : null;
    if (reason !== null && (reason.length < 3 || reason.length > 1_000)) {
      throw new TypeError("Agreement transition reason must be between 3 and 1,000 characters");
    }
    const payload = { agreementId, action, reason };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const agreementResult = await client.query(
        "SELECT id, invitation_id, candidate_owner_organization_id, partner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256, scope_snapshot, proposal_id FROM opportunity_partner_scope_agreements WHERE id = $1",
        [agreementId]
      );
      const agreement = agreementResult.rows[0];
      if (!agreement) {
        const error = new Error("coalition_agreement_not_found");
        error.code = "COALITION_AGREEMENT_NOT_FOUND";
        throw error;
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `opportunity-partner-invitation:${agreement.invitation_id}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM opportunity_partner_scope_agreement_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_agreement_idempotency_key_reused");
          error.code = "COALITION_AGREEMENT_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getOpportunityPartnerScopeAgreement(client, agreementId, true);
      }
      const result = await client.query(
        `INSERT INTO opportunity_partner_scope_agreement_events
          (agreement_id, invitation_id, actor_organization_id, actor_principal_id,
           action, reason, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, action, created_at`,
        [agreementId, agreement.invitation_id, organizationId, principalId,
          action, reason, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `opportunity_partner_scope.${action}`,
        resourceType: "opportunity_partner_scope_agreement", resourceId: agreementId, requestId,
        payload: { eventId: result.rows[0].id, invitationId: agreement.invitation_id, reason }
      });
      const agreementState = await this.getOpportunityPartnerScopeAgreement(client, agreementId);
      if (action === "partner_approved" && agreementState.approved_parties === 2
        && agreementState.revocation_events === 0) {
        await this.createCoalitionExecutionWorkspaceFromAgreement(client, principalId, organizationId, agreement, requestId);
      }
      return agreementState;
    });
  }

  async createCoalitionExecutionWorkspaceFromAgreement(client, principalId, organizationId, agreement, requestId = null) {
    const state = await this.getOpportunityPartnerScopeAgreement(client, agreement.id);
    if (!state || state.approved_parties !== 2 || state.revocation_events !== 0) {
      const error = new Error("coalition_execution_requires_dual_party_scope_approval");
      error.code = "COALITION_EXECUTION_NOT_APPROVED";
      throw error;
    }
    const payload = { agreementId: agreement.id, candidateVersion: state.candidate_version, scopeSnapshot: state.scope_snapshot };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    const workspaceId = randomUUID();
    await client.query(
      `INSERT INTO coalition_execution_workspaces
        (id, agreement_id, candidate_owner_organization_id, partner_organization_id,
         candidate_id, candidate_version, scope_snapshot, created_by,
         idempotency_key, request_fingerprint, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`,
      [workspaceId, agreement.id, agreement.candidate_owner_organization_id,
        agreement.partner_organization_id, agreement.candidate_id, agreement.candidate_version,
        JSON.stringify(agreement.scope_snapshot), principalId, randomUUID(), fingerprint, requestId]
    );
    await appendAuditEvent(client, {
      organizationId, principalId, action: "coalition_execution.workspace_created",
      resourceType: "coalition_execution_workspace", resourceId: workspaceId, requestId,
      payload: { agreementId: agreement.id, candidateId: agreement.candidate_id,
        candidateVersion: agreement.candidate_version, partnerOrganizationId: agreement.partner_organization_id }
    });
    return workspaceId;
  }

  async listCoalitionExecutionWorkspaces(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT w.*, a.scope_snapshot AS agreed_scope_snapshot, a.accepted_proposal_version,
                (SELECT count(*)::int FROM coalition_execution_milestones m WHERE m.workspace_id = w.id) AS total_milestones,
                (SELECT count(*)::int FROM coalition_execution_milestones m WHERE m.workspace_id = w.id AND m.status = 'accepted') AS accepted_milestones,
                (SELECT count(*)::int FROM coalition_execution_evidence e WHERE e.workspace_id = w.id) AS evidence_count,
                (SELECT count(*)::int FROM coalition_execution_outcomes o WHERE o.workspace_id = w.id) AS outcome_count
           FROM coalition_execution_workspaces w
           JOIN opportunity_partner_scope_agreements a ON a.id = w.agreement_id
          WHERE w.candidate_owner_organization_id = $1 OR w.partner_organization_id = $1
          ORDER BY w.created_at DESC`,
        [organizationId]
      );
      return { data: result.rows };
    });
  }

  async listCoalitionExecutionMilestones(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT m.*,
                latest.action AS latest_action, latest.note AS latest_note,
                latest.created_at AS latest_event_at
           FROM coalition_execution_milestones m
           LEFT JOIN LATERAL (
             SELECT action, note, created_at FROM coalition_execution_milestone_events
              WHERE milestone_id = m.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE m.workspace_id = $1
          ORDER BY m.milestone_number ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
  }

  async listCoalitionExecutionEvidence(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT e.*,
                latest.decision AS latest_review_decision,
                latest.note AS latest_review_note,
                latest.created_at AS latest_reviewed_at,
                latest.reviewer_organization_id
           FROM coalition_execution_evidence e
           LEFT JOIN LATERAL (
             SELECT decision, note, created_at, reviewer_organization_id
               FROM coalition_execution_evidence_review_events
              WHERE evidence_id = e.id ORDER BY created_at DESC, id DESC LIMIT 1
           ) latest ON true
          WHERE e.workspace_id = $1
          ORDER BY e.created_at ASC, e.id ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
  }

  async createCoalitionExecutionMilestone(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "idempotency key");
    const targetDate = input?.targetDate == null ? null : String(input.targetDate);
    if (!input || typeof input.title !== "string" || input.title.trim().length < 5 || input.title.length > 240
      || typeof input.description !== "string" || input.description.trim().length < 20 || input.description.length > 3000
      || typeof input.responsibleOrganizationId !== "string"
      || !Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length < 1 || input.acceptanceCriteria.length > 30
      || input.acceptanceCriteria.some(value => typeof value !== "string" || value.trim().length < 3 || value.length > 500)
      || (targetDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(targetDate))) {
      throw new TypeError("A bounded milestone title, description, responsible coalition party, acceptance criteria, and optional target date are required");
    }
    const payload = { workspaceId, ...input, targetDate };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_milestones WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_milestone_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const workspace = await client.query("SELECT * FROM coalition_execution_workspaces WHERE id = $1", [workspaceId]);
      if (!workspace.rows[0] || ![workspace.rows[0].candidate_owner_organization_id, workspace.rows[0].partner_organization_id].includes(organizationId)) {
        const error = new Error("coalition_execution_workspace_not_found");
        error.code = "COALITION_EXECUTION_WORKSPACE_NOT_FOUND";
        throw error;
      }
      const number = await client.query(
        "SELECT COALESCE(max(milestone_number),0)::int + 1 AS next_number FROM coalition_execution_milestones WHERE workspace_id = $1",
        [workspaceId]
      );
      const id = randomUUID();
      const result = await client.query(
        `INSERT INTO coalition_execution_milestones
          (id, workspace_id, milestone_number, title, description, responsible_organization_id,
           target_date, acceptance_criteria, created_by, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)
         RETURNING *`,
        [id, workspaceId, number.rows[0].next_number, input.title.trim(), input.description.trim(),
          input.responsibleOrganizationId, targetDate, JSON.stringify(input.acceptanceCriteria), principalId,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.milestone_created",
        resourceType: "coalition_execution_milestone", resourceId: id, requestId,
        payload: { workspaceId, milestoneNumber: number.rows[0].next_number,
          responsibleOrganizationId: input.responsibleOrganizationId, targetDate }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async transitionCoalitionExecutionMilestone(principalId, organizationId, milestoneId, action, input, idempotencyKey, requestId = null) {
    assertUuid(milestoneId, "coalition execution milestone");
    assertUuid(idempotencyKey, "idempotency key");
    if (!["started", "blocked", "submitted", "accepted", "rejected", "reopened", "cancelled"].includes(action)) {
      throw new TypeError("Unsupported coalition milestone transition");
    }
    const note = typeof input?.note === "string" ? input.note.trim() : null;
    const payload = { milestoneId, action, note };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_milestone_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_milestone_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return this.getCoalitionExecutionMilestone(client, milestoneId, true);
      }
      const milestone = await client.query(
        "SELECT id, workspace_id, responsible_organization_id FROM coalition_execution_milestones WHERE id = $1",
        [milestoneId]
      );
      if (!milestone.rows[0]) {
        const error = new Error("coalition_execution_milestone_not_found");
        error.code = "COALITION_EXECUTION_MILESTONE_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_milestone_events
          (milestone_id, workspace_id, actor_organization_id, actor_principal_id,
           action, note, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, action, created_at`,
        [milestoneId, milestone.rows[0].workspace_id, organizationId, principalId,
          action, note, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.milestone.${action}`,
        resourceType: "coalition_execution_milestone", resourceId: milestoneId, requestId,
        payload: { eventId: result.rows[0].id, workspaceId: milestone.rows[0].workspace_id, note }
      });
      return this.getCoalitionExecutionMilestone(client, milestoneId, false);
    });
  }

  async getCoalitionExecutionMilestone(client, milestoneId, replayed = false) {
    const result = await client.query(
      `SELECT m.*,
              latest.action AS latest_action, latest.note AS latest_note,
              latest.created_at AS latest_event_at
         FROM coalition_execution_milestones m
         LEFT JOIN LATERAL (
           SELECT action, note, created_at FROM coalition_execution_milestone_events
            WHERE milestone_id = m.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
        WHERE m.id = $1`,
      [milestoneId]
    );
    return result.rows[0] ? { ...result.rows[0], replayed } : null;
  }

  async submitCoalitionExecutionEvidence(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "idempotency key");
    if (!input || typeof input.title !== "string" || input.title.trim().length < 5 || input.title.length > 240
      || typeof input.description !== "string" || input.description.trim().length < 20 || input.description.length > 3000
      || typeof input.sourceUrl !== "string" || !/^https:\/\//i.test(input.sourceUrl)
      || typeof input.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.contentSha256)
      || !["deliverable", "verification", "financial_report", "beneficiary_feedback", "outcome_measure", "other"].includes(input.evidenceType)
      || (input.metricSnapshot !== undefined && (!input.metricSnapshot || typeof input.metricSnapshot !== "object" || Array.isArray(input.metricSnapshot)))) {
      throw new TypeError("A valid evidence type, title, description, HTTPS source, SHA-256 and optional metric snapshot are required");
    }
    const payload = { workspaceId, ...input };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query("SELECT id, request_fingerprint FROM coalition_execution_evidence WHERE idempotency_key = $1", [idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_evidence_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evidence
          (workspace_id, milestone_id, submitted_by_organization_id, submitted_by, evidence_type,
           title, description, source_url, content_sha256, measurement_period_start,
           measurement_period_end, metric_snapshot, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
         RETURNING *`,
        [workspaceId, input.milestoneId ?? null, organizationId, principalId, input.evidenceType,
          input.title.trim(), input.description.trim(), input.sourceUrl, input.contentSha256,
          input.measurementPeriodStart ?? null, input.measurementPeriodEnd ?? null,
          JSON.stringify(input.metricSnapshot ?? {}), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.evidence_submitted",
        resourceType: "coalition_execution_evidence", resourceId: result.rows[0].id, requestId,
        payload: { workspaceId, milestoneId: input.milestoneId ?? null,
          evidenceType: input.evidenceType, contentSha256: input.contentSha256 }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async reviewCoalitionExecutionEvidence(principalId, organizationId, evidenceId, decision, note, idempotencyKey, requestId = null) {
    assertUuid(evidenceId, "coalition evidence");
    assertUuid(idempotencyKey, "evidence review idempotency key");
    if (!["accepted", "rejected"].includes(decision) || typeof note !== "string" || note.trim().length < 10 || note.trim().length > 2000) {
      throw new TypeError("An accepted/rejected evidence decision and reason are required");
    }
    const fingerprint = createHash("sha256").update(canonicalJson({ evidenceId, decision, note: note.trim() })).digest("hex");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `coalition-evidence:${evidenceId}`
      ]);
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_evidence_review_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_evidence_review_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const evidence = await client.query(
        "SELECT * FROM coalition_execution_evidence WHERE id = $1",
        [evidenceId]
      );
      if (!evidence.rows[0]) {
        const error = new Error("coalition_execution_evidence_not_found");
        error.code = "COALITION_EXECUTION_EVIDENCE_NOT_FOUND";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evidence_review_events
          (evidence_id, workspace_id, reviewer_organization_id, reviewer,
           decision, note, content_sha256, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [evidenceId, evidence.rows[0].workspace_id, organizationId, principalId,
          decision, note.trim(), evidence.rows[0].content_sha256, idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.evidence_${decision}`,
        resourceType: "coalition_execution_evidence", resourceId: evidenceId, requestId,
        payload: { reviewEventId: result.rows[0].id, contentSha256: evidence.rows[0].content_sha256, note: note.trim() }
      });
      return result.rows[0];
    });
  }

  async reportCoalitionExecutionOutcome(principalId, organizationId, workspaceId, evidenceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(evidenceId, "coalition evidence");
    assertUuid(idempotencyKey, "outcome idempotency key");
    if (!input || typeof input.metricCode !== "string" || input.metricCode.trim().length < 2 || input.metricCode.length > 100
      || typeof input.metricName !== "string" || input.metricName.trim().length < 3 || input.metricName.length > 240
      || typeof input.value !== "number" || !Number.isFinite(input.value)
      || typeof input.unit !== "string" || input.unit.trim().length < 1 || input.unit.length > 40
      || typeof input.measurementMethod !== "string" || input.measurementMethod.trim().length < 20 || input.measurementMethod.length > 2000
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.measurementPeriodStart)
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.measurementPeriodEnd)
      || input.measurementPeriodEnd < input.measurementPeriodStart) {
      throw new TypeError("A valid measured outcome, unit, methodology, and date-bounded reporting period are required");
    }
    const payload = { workspaceId, evidenceId, ...input };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, organizationId, "write", async client => {
      const prior = await client.query("SELECT id, request_fingerprint FROM coalition_execution_outcomes WHERE idempotency_key = $1", [idempotencyKey]);
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("coalition_outcome_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const outcomeContext = await client.query(
        `SELECT e.workspace_id, e.submitted_by_organization_id, r.decision
           FROM coalition_execution_evidence e
           JOIN coalition_execution_evidence_review_events r ON r.evidence_id = e.id
          WHERE e.id = $1
          ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
        [evidenceId]
      );
      if (!outcomeContext.rows[0] || outcomeContext.rows[0].workspace_id !== workspaceId
        || outcomeContext.rows[0].submitted_by_organization_id !== organizationId
        || outcomeContext.rows[0].decision !== "accepted") {
        const error = new Error("coalition_outcome_requires_accepted_evidence");
        error.code = "COALITION_EXECUTION_EVIDENCE_NOT_ACCEPTED";
        throw error;
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_outcomes
          (workspace_id, evidence_id, reported_by_organization_id, metric_code, metric_name,
           metric_value, unit, baseline_value, target_value, measurement_method,
           measurement_period_start, measurement_period_end, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [workspaceId, evidenceId, organizationId, input.metricCode.trim(), input.metricName.trim(),
          input.value, input.unit.trim(), input.baselineValue ?? null, input.targetValue ?? null,
          input.measurementMethod.trim(), input.measurementPeriodStart, input.measurementPeriodEnd,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: "coalition_execution.outcome_reported",
        resourceType: "coalition_execution_outcome", resourceId: result.rows[0].id, requestId,
        payload: { workspaceId, evidenceId, metricCode: input.metricCode.trim(),
          metricValue: input.value, unit: input.unit.trim(),
          verificationStatus: "reported", measurementPeriodStart: input.measurementPeriodStart,
          measurementPeriodEnd: input.measurementPeriodEnd }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async verifyAuditChain(principalId, organizationId, { maxEvents = 10_000 } = {}) {
    const safeLimit = Number.isSafeInteger(maxEvents) ? Math.min(10_000, Math.max(1, maxEvents)) : 10_000;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const [events, total] = await Promise.all([
        client.query(
          `SELECT organization_id, sequence_no, actor_principal_id, action,
                  resource_type, resource_id, request_id, payload,
                  previous_hash, event_hash, occurred_at
             FROM audit_events
            WHERE organization_id = $1
            ORDER BY sequence_no ASC
            LIMIT $2`,
          [organizationId, safeLimit]
        ),
        client.query(
          "SELECT count(*)::int AS count FROM audit_events WHERE organization_id = $1",
          [organizationId]
        )
      ]);
      return verifyAuditEvents(events.rows, total.rows[0]?.count ?? 0);
    });
  }


  async recordCoalitionExecutionEvaluatorAuthorization(principalId, organizationId, workspaceId, input, idempotencyKey, requestId = null) {
    assertUuid(workspaceId, "coalition execution workspace");
    assertUuid(idempotencyKey, "evaluator authorization idempotency key");
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !["authorized", "revoked"].includes(input.action)
      || typeof input.evaluatorOrganizationId !== "string") {
      throw new TypeError("A valid evaluator organization and authorization action are required");
    }
    assertUuid(input.evaluatorOrganizationId, "evaluator organization");
    return this.withTenant(principalId, organizationId, "administer", async client => {
      const workspace = await client.query(
        "SELECT candidate_owner_organization_id, partner_organization_id, status FROM coalition_execution_workspaces WHERE id = $1",
        [workspaceId]
      );
      const row = workspace.rows[0];
      if (!row || ![row.candidate_owner_organization_id, row.partner_organization_id].includes(organizationId)) {
        const error = new Error("coalition_execution_workspace_not_found");
        error.code = "COALITION_EXECUTION_WORKSPACE_NOT_FOUND";
        throw error;
      }
      const appointment = createEvaluatorAppointmentSnapshot({
        workspaceId,
        evaluatorOrganizationId: input.evaluatorOrganizationId,
        partyOrganizationIds: [row.candidate_owner_organization_id, row.partner_organization_id],
        independenceDeclaration: input.independenceDeclaration,
        conflictDisclosure: input.conflictDisclosure
      });
      if (input.appointmentSnapshotSha256 && input.appointmentSnapshotSha256 !== appointment.appointmentSnapshotSha256) {
        const error = new Error("evaluator_appointment_snapshot_mismatch");
        error.code = "EVALUATOR_APPOINTMENT_SNAPSHOT_MISMATCH";
        throw error;
      }
      const payload = {
        workspaceId, evaluatorOrganizationId: input.evaluatorOrganizationId,
        action: input.action, appointmentSnapshotSha256: appointment.appointmentSnapshotSha256,
        independenceDeclaration: appointment.independenceDeclaration,
        conflictDisclosure: appointment.conflictDisclosure
      };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_evaluator_authorization_events WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("evaluator_authorization_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true, appointmentSnapshotSha256: appointment.appointmentSnapshotSha256 };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_evaluator_authorization_events
          (workspace_id, evaluator_organization_id, authorizing_organization_id,
           actor_principal_id, action, appointment_snapshot_sha256, independence_declaration,
           conflict_disclosure, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
         RETURNING id, action, appointment_snapshot_sha256, created_at`,
        [workspaceId, input.evaluatorOrganizationId, organizationId, principalId, input.action,
          appointment.appointmentSnapshotSha256, appointment.independenceDeclaration,
          JSON.stringify(appointment.conflictDisclosure), idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId, principalId, action: `coalition_execution.evaluator_${input.action}`,
        resourceType: "coalition_execution_workspace", resourceId: workspaceId, requestId,
        payload: { evaluatorOrganizationId: input.evaluatorOrganizationId,
          appointmentSnapshotSha256: appointment.appointmentSnapshotSha256,
          authorizationEventId: result.rows[0].id }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async recordCoalitionExecutionIndependentVerification(principalId, evaluatorOrganizationId, input, idempotencyKey, requestId = null) {
    assertUuid(evaluatorOrganizationId, "evaluator organization");
    assertUuid(input?.workspaceId, "coalition execution workspace");
    assertUuid(input?.outcomeId, "coalition execution outcome");
    assertUuid(input?.evidenceId, "coalition execution evidence");
    assertUuid(idempotencyKey, "independent verification idempotency key");
    const record = createIndependentVerificationRecord(input);
    const payload = {
      workspaceId: input.workspaceId, outcomeId: input.outcomeId, evidenceId: input.evidenceId,
      evaluatorOrganizationId, ...record
    };
    const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    return this.withTenant(principalId, evaluatorOrganizationId, "administer", async client => {
      const prior = await client.query(
        "SELECT id, request_fingerprint FROM coalition_execution_independent_verifications WHERE idempotency_key = $1",
        [idempotencyKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].request_fingerprint !== fingerprint) {
          const error = new Error("independent_verification_idempotency_key_reused");
          error.code = "COALITION_EXECUTION_IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { ...prior.rows[0], replayed: true };
      }
      const result = await client.query(
        `INSERT INTO coalition_execution_independent_verifications
          (workspace_id, outcome_id, evidence_id, evaluator_organization_id, reviewer_principal_id,
           decision, evidence_sha256, appointment_snapshot_sha256, methodology, findings, limitations,
           verified_metric_value, verified_unit, idempotency_key, request_fingerprint, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [input.workspaceId, input.outcomeId, input.evidenceId, evaluatorOrganizationId, principalId,
          record.decision, record.evidenceSha256, record.appointmentSnapshotSha256, record.methodology,
          record.findings, record.limitations, record.verifiedMetricValue, record.verifiedUnit,
          idempotencyKey, fingerprint, requestId]
      );
      await appendAuditEvent(client, {
        organizationId: evaluatorOrganizationId, principalId,
        action: `coalition_execution.outcome_${record.decision}`,
        resourceType: "coalition_execution_outcome", resourceId: input.outcomeId, requestId,
        payload: { verificationId: result.rows[0].id, evidenceId: input.evidenceId,
          evidenceSha256: record.evidenceSha256, appointmentSnapshotSha256: record.appointmentSnapshotSha256 }
      });
      return { ...result.rows[0], replayed: false };
    });
  }

  async listCoalitionExecutionIndependentVerifications(principalId, organizationId, workspaceId) {
    assertUuid(workspaceId, "coalition execution workspace");
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT * FROM coalition_execution_independent_verifications
          WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`,
        [workspaceId]
      );
      return { data: result.rows };
    });
  }

  async listAuditEvents(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT id, sequence_no, actor_principal_id, action, resource_type,
                resource_id, request_id, payload, previous_hash, event_hash, occurred_at
           FROM audit_events
          WHERE organization_id = $1
          ORDER BY sequence_no DESC
          LIMIT $2 OFFSET $3`,
        [organizationId, safeLimit, safeOffset]
      );
      return result.rows;
    });
  }
}

attachFunderLifecycle(PostgresStore);
