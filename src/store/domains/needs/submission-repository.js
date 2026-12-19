import { createHash } from "node:crypto";
import { canonicalJson } from "../../shared/audit-chain.js";

export function attachNeedSubmissionRepository(PostgresStore, { assertUuid, appendAuditEvent }) {
  class SubmissionRepository extends PostgresStore {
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


  }
  for (const name of Object.getOwnPropertyNames(SubmissionRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(SubmissionRepository.prototype, name)
    );
  }
}
