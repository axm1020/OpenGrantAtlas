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
