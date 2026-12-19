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
import { attachNetworkDiscoveryRepository } from "./store/domains/network/repository.js";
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

attachFunderLifecycle(PostgresStore, { appendAuditEvent });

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

attachNetworkDiscoveryRepository(PostgresStore, {
  assertUuid, appendAuditEvent, assessNeedReadiness, rankNeedDeliveryPartners
});
