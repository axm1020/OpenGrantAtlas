import { createHash } from "node:crypto";

export function attachComplianceRepository(PostgresStore, { assertUuid, appendAuditEvent, canonicalJson }) {
  class ComplianceRepository extends PostgresStore {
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


  }
  for (const name of Object.getOwnPropertyNames(ComplianceRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
      Object.getOwnPropertyDescriptor(ComplianceRepository.prototype, name)
    );
  }
}
