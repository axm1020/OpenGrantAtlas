-- Tenant-owned demand-side records. Cross-tenant graph publication remains disabled
-- until explicit consent, independent evidence review, and privacy-preserving aggregation ship.
CREATE TABLE unfunded_needs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  idempotency_key uuid,
  request_fingerprint text,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 180),
  problem_statement text NOT NULL CHECK (length(trim(problem_statement)) BETWEEN 40 AND 4000),
  category text NOT NULL CHECK (category IN ('agriculture','climate','digital_inclusion','education','energy','governance','health','housing','humanitarian','mobility','research','water','other')),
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

CREATE INDEX unfunded_needs_tenant_updated_idx ON unfunded_needs(organization_id, updated_at DESC, id);
CREATE INDEX unfunded_needs_tenant_category_idx ON unfunded_needs(organization_id, category, status, sharing_scope);
CREATE INDEX unfunded_needs_capabilities_gin_idx ON unfunded_needs USING gin(requested_capabilities);

CREATE TABLE need_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  need_id uuid NOT NULL,
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  source_type text NOT NULL CHECK (source_type IN ('official','research','first_party','other')),
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','verified','disputed','rejected')),
  observed_at timestamptz,
  submitted_by text NOT NULL,
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text CHECK (review_note IS NULL OR length(review_note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, need_id) REFERENCES unfunded_needs(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, need_id, source_url, content_hash),
  CHECK (
    (review_status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (review_status IN ('verified','disputed','rejected') AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
  )
);
CREATE INDEX need_evidence_review_idx ON need_evidence(organization_id, review_status, created_at DESC);

CREATE FUNCTION guard_need_evidence_review_transition() RETURNS trigger
LANGUAGE plpgsql AS $
BEGIN
  IF OLD.review_status <> 'pending' THEN
    RAISE EXCEPTION 'need_evidence_review_is_immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.review_status = 'pending' OR NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
     OR NEW.review_note IS NULL OR length(trim(NEW.review_note)) = 0 THEN
    RAISE EXCEPTION 'need_evidence_review_decision_required' USING ERRCODE = '23514';
  END IF;
  IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id
     OR NEW.need_id <> OLD.need_id OR NEW.source_url <> OLD.source_url
     OR NEW.content_hash <> OLD.content_hash OR NEW.source_type <> OLD.source_type
     OR NEW.submitted_by <> OLD.submitted_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'need_evidence_source_is_immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$;

CREATE TRIGGER need_evidence_review_transition_guard
  BEFORE UPDATE ON need_evidence
  FOR EACH ROW EXECUTE FUNCTION guard_need_evidence_review_transition();

CREATE TABLE need_evidence_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  reviewer text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('verified','disputed','rejected')),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 4000),
  source_content_hash text NOT NULL CHECK (source_content_hash ~ '^[a-f0-9]{64}
CREATE TABLE organization_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 2000),
  capability_tags text[] NOT NULL CHECK (cardinality(capability_tags) BETWEEN 1 AND 30),
  sectors text[] NOT NULL DEFAULT '{}',
  geographies text[] NOT NULL DEFAULT '{}',
  availability_status text NOT NULL DEFAULT 'unknown' CHECK (availability_status IN ('available','limited','unavailable','unknown')),
  sharing_scope text NOT NULL DEFAULT 'private' CHECK (sharing_scope IN ('private','consortium','public')),
  evidence_url text CHECK (evidence_url IS NULL OR evidence_url ~ '^https://'),
  evidence_hash text CHECK (evidence_hash IS NULL OR evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((evidence_url IS NULL) = (evidence_hash IS NULL))
);
CREATE INDEX organization_capabilities_tags_gin_idx ON organization_capabilities USING gin(capability_tags);

CREATE TABLE funding_program_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept jsonb NOT NULL CHECK (jsonb_typeof(concept) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) >= 2),
  lifecycle_state text NOT NULL DEFAULT 'draft' CHECK (lifecycle_state IN ('draft','awaiting_consent','approved','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX funding_program_concepts_tenant_updated_idx ON funding_program_concepts(organization_id, updated_at DESC);

ALTER TABLE unfunded_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE unfunded_needs FORCE ROW LEVEL SECURITY;
ALTER TABLE need_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts FORCE ROW LEVEL SECURITY;

CREATE POLICY unfunded_needs_member_read ON unfunded_needs FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY unfunded_needs_editor_insert ON unfunded_needs FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY unfunded_needs_editor_update ON unfunded_needs FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY need_evidence_member_read ON need_evidence FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = need_evidence.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY need_evidence_editor_insert ON need_evidence FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND submitted_by = current_setting('app.principal_id', true)
  AND review_status = 'pending'
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = need_evidence.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY unfunded_needs_curator_read ON unfunded_needs FOR SELECT USING (
  pg_has_role(current_user, 'opengrant_reviewer', 'member')
);
CREATE POLICY need_evidence_curator_read ON need_evidence FOR SELECT USING (
  pg_has_role(current_user, 'opengrant_reviewer', 'member')
);
CREATE POLICY need_evidence_curator_update ON need_evidence FOR UPDATE USING (
  pg_has_role(current_user, 'opengrant_reviewer', 'member')
) WITH CHECK (
  pg_has_role(current_user, 'opengrant_reviewer', 'member')
);
ALTER TABLE need_evidence_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_evidence_review_events FORCE ROW LEVEL SECURITY;
CREATE POLICY need_evidence_review_events_curator_read ON need_evidence_review_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY need_evidence_review_events_curator_insert ON need_evidence_review_events
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY organization_capabilities_member_read ON organization_capabilities FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY organization_capabilities_editor_insert ON organization_capabilities FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY organization_capabilities_editor_update ON organization_capabilities FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY funding_program_concepts_member_read ON funding_program_concepts FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_concepts_editor_insert ON funding_program_concepts FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_concepts_editor_update ON funding_program_concepts FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
),
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, evidence_id)
    REFERENCES need_evidence(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (request_id)
);

CREATE TABLE organization_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 20 AND 2000),
  capability_tags text[] NOT NULL CHECK (cardinality(capability_tags) BETWEEN 1 AND 30),
  sectors text[] NOT NULL DEFAULT '{}',
  geographies text[] NOT NULL DEFAULT '{}',
  availability_status text NOT NULL DEFAULT 'unknown' CHECK (availability_status IN ('available','limited','unavailable','unknown')),
  sharing_scope text NOT NULL DEFAULT 'private' CHECK (sharing_scope IN ('private','consortium','public')),
  evidence_url text CHECK (evidence_url IS NULL OR evidence_url ~ '^https://'),
  evidence_hash text CHECK (evidence_hash IS NULL OR evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((evidence_url IS NULL) = (evidence_hash IS NULL))
);
CREATE INDEX organization_capabilities_tags_gin_idx ON organization_capabilities USING gin(capability_tags);

CREATE TABLE funding_program_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 8 AND 240),
  concept jsonb NOT NULL CHECK (jsonb_typeof(concept) = 'object'),
  source_need_ids uuid[] NOT NULL CHECK (cardinality(source_need_ids) >= 2),
  lifecycle_state text NOT NULL DEFAULT 'draft' CHECK (lifecycle_state IN ('draft','awaiting_consent','approved','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX funding_program_concepts_tenant_updated_idx ON funding_program_concepts(organization_id, updated_at DESC);

ALTER TABLE unfunded_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE need_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE unfunded_needs FORCE ROW LEVEL SECURITY;
ALTER TABLE need_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_capabilities FORCE ROW LEVEL SECURITY;
ALTER TABLE funding_program_concepts FORCE ROW LEVEL SECURITY;

CREATE POLICY unfunded_needs_member_read ON unfunded_needs FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY unfunded_needs_editor_insert ON unfunded_needs FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY unfunded_needs_editor_update ON unfunded_needs FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = unfunded_needs.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY need_evidence_member_read ON need_evidence FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = need_evidence.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY need_evidence_editor_insert ON need_evidence FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND submitted_by = current_setting('app.principal_id', true)
  AND review_status = 'pending'
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = need_evidence.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY organization_capabilities_member_read ON organization_capabilities FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY organization_capabilities_editor_insert ON organization_capabilities FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY organization_capabilities_editor_update ON organization_capabilities FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = organization_capabilities.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);

CREATE POLICY funding_program_concepts_member_read ON funding_program_concepts FOR SELECT USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true))
);
CREATE POLICY funding_program_concepts_editor_insert ON funding_program_concepts FOR INSERT WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND created_by = current_setting('app.principal_id', true)
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
CREATE POLICY funding_program_concepts_editor_update ON funding_program_concepts FOR UPDATE USING (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
) WITH CHECK (
  organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  AND EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = funding_program_concepts.organization_id AND m.principal_id = current_setting('app.principal_id', true) AND m.role IN ('owner','admin','editor'))
);
