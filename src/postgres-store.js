import { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, verifyAuditEvents } from "./store/shared/audit-chain.js";
export { verifyAuditEvents } from "./store/shared/audit-chain.js";
import { attachCatalogueRepository } from "./store/domains/catalogue/repository.js";
import { attachFunderLifecycle } from "./store/domains/funders/repository.js";
import { attachCoalitionExecutionRepository } from "./store/domains/execution/repository.js";
import { attachProjectRepository } from "./store/domains/projects/repository.js";
import { attachNeedRepository } from "./store/domains/needs/repository.js";
import { attachPartnerRepository } from "./store/domains/partners/repository.js";
import { attachComplianceRepository } from "./store/domains/compliance/repository.js";
import { attachFundingProgramRepository } from "./store/domains/funding-programs/repository.js";
import { createEvaluatorAppointmentSnapshot, createIndependentVerificationRecord } from "./independent-outcome-verification.js";
import { createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals } from "./source-set-amendments.js";
import { assessNeedReadiness } from "./need-intelligence.js";
import { rankNeedDeliveryPartners } from "./delivery-matching.js";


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


const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value, label) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new TypeError(`A valid ${label} UUID is required`);
  }
}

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

attachCatalogueRepository(PostgresStore);

attachFunderLifecycle(PostgresStore);

attachCoalitionExecutionRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createEvaluatorAppointmentSnapshot, createIndependentVerificationRecord, verifyAuditEvents
});

attachProjectRepository(PostgresStore, { assertUuid, appendAuditEvent });

attachNeedRepository(PostgresStore, { assertUuid, appendAuditEvent });

attachPartnerRepository(PostgresStore, { assertUuid, appendAuditEvent, canonicalJson });

attachComplianceRepository(PostgresStore, { assertUuid, appendAuditEvent, canonicalJson });

attachFundingProgramRepository(PostgresStore, {
  assertUuid, appendAuditEvent, canonicalJson,
  createSourceSetAmendmentSnapshot, summarizeSourceSetAmendmentApprovals
});
