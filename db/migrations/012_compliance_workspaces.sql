-- Durable, tenant-isolated compliance workspaces and task state.
CREATE TABLE compliance_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id uuid,
  jurisdiction text NOT NULL CHECK (jurisdiction IN ('US_FEDERAL','UK_GOVERNMENT')),
  actor text NOT NULL CHECK (actor IN ('recipient','grant_maker')),
  ruleset_version text NOT NULL CHECK (length(trim(ruleset_version)) BETWEEN 1 AND 100),
  scope_status text NOT NULL CHECK (length(trim(scope_status)) BETWEEN 1 AND 80),
  assessment jsonb NOT NULL CHECK (jsonb_typeof(assessment) = 'object'),
  created_by text NOT NULL,
  idempotency_key uuid,
  request_fingerprint text CHECK (request_fingerprint IS NULL OR request_fingerprint ~ '^[a-f0-9]{64}$')
  FOREIGN KEY (organization_id, project_id)
    REFERENCES projects(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE compliance_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  assessment_id uuid NOT NULL REFERENCES compliance_assessments(id) ON DELETE CASCADE,
  rule_id text NOT NULL CHECK (length(trim(rule_id)) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 240),
  actor text NOT NULL CHECK (actor IN ('recipient','grant_maker')),
  citation text NOT NULL CHECK (length(trim(citation)) BETWEEN 1 AND 300),
  applicability text NOT NULL CHECK (applicability IN ('applicable','not_applicable','needs_confirmation')),
  status text NOT NULL DEFAULT 'not_assessed'
    CHECK (status IN ('not_assessed','complete','in_progress','missing','needs_review','not_applicable')),
  reviewer_approved_not_applicable boolean NOT NULL DEFAULT false,
  required_evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_evidence) = 'array'),
  owner text CHECK (owner IS NULL OR length(owner) <= 120),
  due_date date,
  estimated_hours numeric(12,2) CHECK (estimated_hours IS NULL OR estimated_hours >= 0),
  estimated_effort_cost numeric(18,2) CHECK (estimated_effort_cost IS NULL OR estimated_effort_cost >= 0),
  currency char(3),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assessment_id, rule_id),
  FOREIGN KEY (organization_id, assessment_id)
    REFERENCES compliance_assessments(organization_id, id) ON DELETE CASCADE,
  CHECK (status <> 'not_applicable' OR reviewer_approved_not_applicable = true),
  CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);

CREATE INDEX compliance_assessments_tenant_updated_idx
  ON compliance_assessments(organization_id, updated_at DESC, id);
CREATE INDEX compliance_tasks_due_idx
  ON compliance_tasks(organization_id, due_date, status)
  WHERE due_date IS NOT NULL AND status NOT IN ('complete','not_applicable');

ALTER TABLE compliance_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_assessments FORCE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY compliance_assessments_member_read ON compliance_assessments
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_assessments_editor_insert ON compliance_assessments
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_assessments_editor_update ON compliance_assessments
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_member_read ON compliance_tasks
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_tasks_editor_insert ON compliance_tasks
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_editor_update ON compliance_tasks
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES projects(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE compliance_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  assessment_id uuid NOT NULL REFERENCES compliance_assessments(id) ON DELETE CASCADE,
  rule_id text NOT NULL CHECK (length(trim(rule_id)) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 240),
  actor text NOT NULL CHECK (actor IN ('recipient','grant_maker')),
  citation text NOT NULL CHECK (length(trim(citation)) BETWEEN 1 AND 300),
  applicability text NOT NULL CHECK (applicability IN ('applicable','not_applicable','needs_confirmation')),
  status text NOT NULL DEFAULT 'not_assessed'
    CHECK (status IN ('not_assessed','complete','in_progress','missing','needs_review','not_applicable')),
  reviewer_approved_not_applicable boolean NOT NULL DEFAULT false,
  required_evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_evidence) = 'array'),
  owner text CHECK (owner IS NULL OR length(owner) <= 120),
  due_date date,
  estimated_hours numeric(12,2) CHECK (estimated_hours IS NULL OR estimated_hours >= 0),
  estimated_effort_cost numeric(18,2) CHECK (estimated_effort_cost IS NULL OR estimated_effort_cost >= 0),
  currency char(3),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assessment_id, rule_id),
  FOREIGN KEY (organization_id, assessment_id)
    REFERENCES compliance_assessments(organization_id, id) ON DELETE CASCADE,
  CHECK (status <> 'not_applicable' OR reviewer_approved_not_applicable = true),
  CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);

CREATE INDEX compliance_assessments_tenant_updated_idx
  ON compliance_assessments(organization_id, updated_at DESC, id);
CREATE INDEX compliance_tasks_due_idx
  ON compliance_tasks(organization_id, due_date, status)
  WHERE due_date IS NOT NULL AND status NOT IN ('complete','not_applicable');

ALTER TABLE compliance_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_assessments FORCE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY compliance_assessments_member_read ON compliance_assessments
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_assessments_editor_insert ON compliance_assessments
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_assessments_editor_update ON compliance_assessments
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_member_read ON compliance_tasks
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_tasks_editor_insert ON compliance_tasks
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_editor_update ON compliance_tasks
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
),
  CHECK (estimated_effort_cost IS NULL OR currency IS NOT NULL)
);

CREATE INDEX compliance_assessments_tenant_updated_idx
  ON compliance_assessments(organization_id, updated_at DESC, id);
CREATE INDEX compliance_tasks_due_idx
  ON compliance_tasks(organization_id, due_date, status)
  WHERE due_date IS NOT NULL AND status NOT IN ('complete','not_applicable');

ALTER TABLE compliance_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_assessments FORCE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY compliance_assessments_member_read ON compliance_assessments
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_assessments_editor_insert ON compliance_assessments
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_assessments_editor_update ON compliance_assessments
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_member_read ON compliance_tasks
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_tasks_editor_insert ON compliance_tasks
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_editor_update ON compliance_tasks
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES projects(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE compliance_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  assessment_id uuid NOT NULL REFERENCES compliance_assessments(id) ON DELETE CASCADE,
  rule_id text NOT NULL CHECK (length(trim(rule_id)) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 240),
  actor text NOT NULL CHECK (actor IN ('recipient','grant_maker')),
  citation text NOT NULL CHECK (length(trim(citation)) BETWEEN 1 AND 300),
  applicability text NOT NULL CHECK (applicability IN ('applicable','not_applicable','needs_confirmation')),
  status text NOT NULL DEFAULT 'not_assessed'
    CHECK (status IN ('not_assessed','complete','in_progress','missing','needs_review','not_applicable')),
  reviewer_approved_not_applicable boolean NOT NULL DEFAULT false,
  required_evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_evidence) = 'array'),
  owner text CHECK (owner IS NULL OR length(owner) <= 120),
  due_date date,
  estimated_hours numeric(12,2) CHECK (estimated_hours IS NULL OR estimated_hours >= 0),
  estimated_effort_cost numeric(18,2) CHECK (estimated_effort_cost IS NULL OR estimated_effort_cost >= 0),
  currency char(3),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assessment_id, rule_id),
  FOREIGN KEY (organization_id, assessment_id)
    REFERENCES compliance_assessments(organization_id, id) ON DELETE CASCADE,
  CHECK (status <> 'not_applicable' OR reviewer_approved_not_applicable = true),
  CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);

CREATE INDEX compliance_assessments_tenant_updated_idx
  ON compliance_assessments(organization_id, updated_at DESC, id);
CREATE INDEX compliance_tasks_due_idx
  ON compliance_tasks(organization_id, due_date, status)
  WHERE due_date IS NOT NULL AND status NOT IN ('complete','not_applicable');

ALTER TABLE compliance_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_assessments FORCE ROW LEVEL SECURITY;
ALTER TABLE compliance_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY compliance_assessments_member_read ON compliance_assessments
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_assessments_editor_insert ON compliance_assessments
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_assessments_editor_update ON compliance_assessments
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_assessments.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_member_read ON compliance_tasks
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY compliance_tasks_editor_insert ON compliance_tasks
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY compliance_tasks_editor_update ON compliance_tasks
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = compliance_tasks.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
