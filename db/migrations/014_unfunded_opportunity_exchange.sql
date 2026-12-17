-- Tenant-owned demand-side records. Cross-tenant graph publication is deliberately
-- disabled until an explicit consent and privacy-preserving aggregation service ships.
CREATE TABLE unfunded_needs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  idempotency_key uuid,
  request_fingerprint text CHECK (request_fingerprint IS NULL OR request_fingerprint ~ '^[a-f0-9]{64} CHECK (length(trim(title)) BETWEEN 8 AND 180),
  problem_statement text NOT NULL CHECK (length(trim(problem_statement)) BETWEEN 40 AND 4000),
  category text NOT NULL CHECK (category IN (
    'agriculture','climate','digital_inclusion','education','energy','governance',
    'health','housing','humanitarian','mobility','research','water','other'
  )),
  geographies text[] NOT NULL CHECK (cardinality(geographies) BETWEEN 1 AND 30),
  requested_capabilities text[] NOT NULL DEFAULT '{}',
  urgency smallint NOT NULL DEFAULT 3 CHECK (urgency BETWEEN 1 AND 5),
  beneficiary_estimate bigint CHECK (beneficiary_estimate IS NULL OR beneficiary_estimate > 0),
  budget_currency char(3),
  budget_min numeric(18,2),
  budget_max numeric(18,2),
  budget_basis text,
  sharing_scope text NOT NULL DEFAULT 'private' CHECK (sharing_scope IN ('private','consortium','public')),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft','submitted','validated','rejected','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, idempotency_key),
  CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)),
  CHECK (
    (budget_currency IS NULL AND budget_min IS NULL AND budget_max IS NULL AND budget_basis IS NULL)
    OR
    (budget_currency ~ '^[A-Z]{3}$' AND budget_min IS NOT NULL AND budget_max IS NOT NULL
      AND budget_min >= 0 AND budget_max >= budget_min
      AND budget_basis IS NOT NULL AND length(trim(budget_basis)) BETWEEN 8 AND 1000)
  ),
  CHECK (array_position(geographies, '') IS NULL),
  CHECK (cardinality(requested_capabilities) <= 30)
);

CREATE INDEX unfunded_needs_tenant_updated_idx
  ON unfunded_needs(organization_id, updated_at DESC, id);
CREATE INDEX unfunded_needs_tenant_category_idx
  ON unfunded_needs(organization_id, category, status, sharing_scope);
CREATE INDEX unfunded_needs_capabilities_gin_idx
  ON unfunded_needs USING gin(requested_capabilities);

CREATE TABLE need_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  source_type text NOT NULL CHECK (source_type IN ('official','research','first_party','other')),
  review_status text NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending','verified','disputed','rejected')),
  observed_at timestamptz,
  submitted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, need_id, source_url, content_hash)
);

CREATE INDEX need_evidence_review_idx
  ON need_evidence(organization_id, review_status, created_at DESC);

CREATE TABLE organization_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 2000),
  capability_tags text[] NOT NULL CHECK (cardinality(capability_tags) BETWEEN 1 AND 30),
  sectors text[] NOT NULL DEFAULT '{}',
  geographies text[] NOT NULL DEFAULT '{}',
  availability_status text NOT NULL DEFAULT 'unknown'
    CHECK (availability_status IN ('available','limited','unavailable','unknown')),
  sharing_scope text NOT NULL DEFAULT 'private'
    CHECK (sharing_scope IN ('private','consortium','public')),
  evidence_url text CHECK (evidence_url IS NULL OR evidence_url ~ '^https://'),
  evidence_hash text CHECK (evidence_hash IS NULL OR evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((evidence_url IS NULL) = (evidence_hash IS NULL))
);

CREATE INDEX organization_capabilities_tags_gin_idx
  ON organization_capabilities USING gin(capability_tags);

CREATE TABLE funding_program_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept jsonb NOT NULL CHECK (jsonb_typeof(concept) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) >= 2),
  lifecycle_state text NOT NULL DEFAULT 'draft'
    CHECK (lifecycle_state IN ('draft','awaiting_consent','approved','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE INDEX funding_program_concepts_tenant_updated_idx
  ON funding_program_concepts(organization_id, updated_at DESC);

ALTER TABLE unfunded_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE unfunded_needs FORCE ROW LEVEL SECURITY;
ALTER TABLE need_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts FORCE ROW LEVEL SECURITY;

CREATE POLICY unfunded_needs_member_read ON unfunded_needs
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY unfunded_needs_editor_insert ON unfunded_needs
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
CREATE POLICY unfunded_needs_editor_update ON unfunded_needs
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY need_evidence_member_read ON need_evidence
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = need_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY need_evidence_editor_insert ON need_evidence
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND submitted_by = current_setting('app.principal_id', true)
    AND review_status = 'pending'
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = need_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY organization_capabilities_member_read ON organization_capabilities
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY organization_capabilities_editor_write ON organization_capabilities
  FOR ALL USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY funding_program_concepts_member_read ON funding_program_concepts
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY funding_program_concepts_editor_write ON funding_program_concepts
  FOR ALL USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 180),
  problem_statement text NOT NULL CHECK (length(trim(problem_statement)) BETWEEN 40 AND 4000),
  category text NOT NULL CHECK (category IN (
    'agriculture','climate','digital_inclusion','education','energy','governance',
    'health','housing','humanitarian','mobility','research','water','other'
  )),
  geographies text[] NOT NULL CHECK (cardinality(geographies) BETWEEN 1 AND 30),
  requested_capabilities text[] NOT NULL DEFAULT '{}',
  urgency smallint NOT NULL DEFAULT 3 CHECK (urgency BETWEEN 1 AND 5),
  beneficiary_estimate bigint CHECK (beneficiary_estimate IS NULL OR beneficiary_estimate > 0),
  budget_currency char(3),
  budget_min numeric(18,2),
  budget_max numeric(18,2),
  budget_basis text,
  sharing_scope text NOT NULL DEFAULT 'private' CHECK (sharing_scope IN ('private','consortium','public')),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft','submitted','validated','rejected','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK (
    (budget_currency IS NULL AND budget_min IS NULL AND budget_max IS NULL AND budget_basis IS NULL)
    OR
    (budget_currency ~ '^[A-Z]{3}$' AND budget_min IS NOT NULL AND budget_max IS NOT NULL
      AND budget_min >= 0 AND budget_max >= budget_min
      AND budget_basis IS NOT NULL AND length(trim(budget_basis)) BETWEEN 8 AND 1000)
  ),
  CHECK (array_position(geographies, '') IS NULL),
  CHECK (cardinality(requested_capabilities) <= 30)
);

CREATE INDEX unfunded_needs_tenant_updated_idx
  ON unfunded_needs(organization_id, updated_at DESC, id);
CREATE INDEX unfunded_needs_tenant_category_idx
  ON unfunded_needs(organization_id, category, status, sharing_scope);
CREATE INDEX unfunded_needs_capabilities_gin_idx
  ON unfunded_needs USING gin(requested_capabilities);

CREATE TABLE need_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  source_type text NOT NULL CHECK (source_type IN ('official','research','first_party','other')),
  review_status text NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending','verified','disputed','rejected')),
  observed_at timestamptz,
  submitted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, need_id)
    REFERENCES unfunded_needs(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, need_id, source_url, content_hash)
);

CREATE INDEX need_evidence_review_idx
  ON need_evidence(organization_id, review_status, created_at DESC);

CREATE TABLE organization_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 2000),
  capability_tags text[] NOT NULL CHECK (cardinality(capability_tags) BETWEEN 1 AND 30),
  sectors text[] NOT NULL DEFAULT '{}',
  geographies text[] NOT NULL DEFAULT '{}',
  availability_status text NOT NULL DEFAULT 'unknown'
    CHECK (availability_status IN ('available','limited','unavailable','unknown')),
  sharing_scope text NOT NULL DEFAULT 'private'
    CHECK (sharing_scope IN ('private','consortium','public')),
  evidence_url text CHECK (evidence_url IS NULL OR evidence_url ~ '^https://'),
  evidence_hash text CHECK (evidence_hash IS NULL OR evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((evidence_url IS NULL) = (evidence_hash IS NULL))
);

CREATE INDEX organization_capabilities_tags_gin_idx
  ON organization_capabilities USING gin(capability_tags);

CREATE TABLE funding_program_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept jsonb NOT NULL CHECK (jsonb_typeof(concept) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) >= 2),
  lifecycle_state text NOT NULL DEFAULT 'draft'
    CHECK (lifecycle_state IN ('draft','awaiting_consent','approved','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE INDEX funding_program_concepts_tenant_updated_idx
  ON funding_program_concepts(organization_id, updated_at DESC);

ALTER TABLE unfunded_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE unfunded_needs FORCE ROW LEVEL SECURITY;
ALTER TABLE need_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts FORCE ROW LEVEL SECURITY;

CREATE POLICY unfunded_needs_member_read ON unfunded_needs
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY unfunded_needs_editor_insert ON unfunded_needs
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
CREATE POLICY unfunded_needs_editor_update ON unfunded_needs
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = unfunded_needs.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY need_evidence_member_read ON need_evidence
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = need_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY need_evidence_editor_insert ON need_evidence
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND submitted_by = current_setting('app.principal_id', true)
    AND review_status = 'pending'
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = need_evidence.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY organization_capabilities_member_read ON organization_capabilities
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY organization_capabilities_editor_write ON organization_capabilities
  FOR ALL USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organization_capabilities.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );

CREATE POLICY funding_program_concepts_member_read ON funding_program_concepts
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
    )
  );
CREATE POLICY funding_program_concepts_editor_write ON funding_program_concepts
  FOR ALL USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funding_program_concepts.organization_id
        AND m.principal_id = current_setting('app.principal_id', true)
        AND m.role IN ('owner','admin','editor')
    )
  );
