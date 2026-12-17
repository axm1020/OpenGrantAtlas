-- Link existing tenant-owned project evidence to compliance tasks with review provenance.
ALTER TABLE project_evidence ADD CONSTRAINT project_evidence_org_id_unique UNIQUE (organization_id, id);
-- The task identity is globally unique, but PostgreSQL requires an exact unique
-- key for the tenant-scoped composite foreign key used below.
ALTER TABLE compliance_tasks
  ADD CONSTRAINT compliance_tasks_org_assessment_id_unique
  UNIQUE (organization_id, assessment_id, id);
CREATE TABLE compliance_task_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  assessment_id uuid NOT NULL,
  task_id uuid NOT NULL,
  project_evidence_id uuid NOT NULL,
  linked_by text NOT NULL,
  review_status text NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending','accepted','rejected')),
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text CHECK (review_note IS NULL OR length(review_note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, task_id, project_evidence_id),
  FOREIGN KEY (organization_id, assessment_id)
    REFERENCES compliance_assessments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, assessment_id, task_id)
    REFERENCES compliance_tasks(organization_id, assessment_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_evidence_id)
    REFERENCES project_evidence(organization_id, id) ON DELETE RESTRICT,
  CHECK (
    (review_status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (review_status IN ('accepted','rejected') AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
  )
);

CREATE INDEX compliance_task_evidence_task_idx
  ON compliance_task_evidence(organization_id, task_id, created_at DESC);

ALTER TABLE compliance_task_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_task_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY compliance_task_evidence_member_read ON compliance_task_evidence
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_task_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_task_evidence_editor_insert ON compliance_task_evidence
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND linked_by = current_setting('app.principal_id', true)
    AND review_status = 'pending'
    AND reviewed_by IS NULL AND reviewed_at IS NULL
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_task_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_task_evidence_reviewer_update ON compliance_task_evidence
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_task_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND reviewed_by = current_setting('app.principal_id', true)
    AND review_status IN ('accepted','rejected')
    AND reviewed_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_task_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin')
    )
  );
