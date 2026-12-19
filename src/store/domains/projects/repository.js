export function attachProjectRepository(PostgresStore, { assertUuid, appendAuditEvent }) {
  class ProjectRepository extends PostgresStore {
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
    
    
  }
  for (const name of Object.getOwnPropertyNames(ProjectRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(ProjectRepository.prototype, name)
    );
  }
}
