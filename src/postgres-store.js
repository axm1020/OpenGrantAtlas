import { Pool } from "pg";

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

  async listOpportunities({ query = "", status = "", limit = 25, offset = 0 } = {}) {
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 25;
    const safeOffset = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
    const q = String(query).trim().slice(0, 120);
    const state = String(status).trim().slice(0, 40);
    const filters = `WHERE ($1 = '' OR (name || ' ' || summary || ' ' || array_to_string(themes, ' ')) ILIKE '%' || $1 || '%')
          AND ($2 = '' OR status = $2)`;
    const [page, total] = await Promise.all([
      this.pool.query(
        `SELECT id, name, summary, source_url, application_url, status,
                verification_status, last_verified_at, next_review_at,
                deadline_at, currency, amount_min, amount_max, themes,
                applicant_types, created_at, updated_at
           FROM opportunities ${filters}
          ORDER BY deadline_at ASC NULLS LAST, updated_at DESC, id ASC
          LIMIT $3 OFFSET $4`,
        [q, state, safeLimit, safeOffset]
      ),
      this.pool.query(`SELECT count(*)::int AS count FROM opportunities ${filters}`, [q, state])
    ]);
    const count = total.rows[0]?.count ?? 0;
    return {
      data: page.rows,
      count,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + page.rows.length < count
    };
  }

  async getOpportunity(id) {
    const result = await this.pool.query(
      "SELECT * FROM opportunities WHERE id = $1",
      [id]
    );
    return result.rows[0] ?? null;
  }

  async createProject(principalId, organizationId, input) {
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

  async listProjects(principalId, organizationId) {
    return this.withTenant(principalId, organizationId, "read", async client => {
      const result = await client.query(
        `SELECT id, name, description, applicant_type, country_code, themes,
                open_source, license_spdx, created_at, updated_at
           FROM projects
          WHERE organization_id = $1
          ORDER BY updated_at DESC, id ASC`,
        [organizationId]
      );
      return result.rows;
    });
  }

  async addProjectEvidence(principalId, organizationId, projectId, evidence) {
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

  async recordMatchRun(principalId, organizationId, projectId, record) {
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
      return result.rows[0];
    });
  }
}
