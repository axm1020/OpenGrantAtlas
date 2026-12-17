-- OpenGrant Atlas PostgreSQL foundation.
-- Apply with a migration runner; this file is not executed by the JSON-backed app.

BEGIN;

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- principal_id is issued by the configured identity provider; credentials are never stored here.
CREATE TABLE organization_memberships (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_id text NOT NULL CHECK (length(trim(principal_id)) BETWEEN 1 AND 255),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, principal_id)
);

CREATE TABLE funders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  canonical_domain text,
  official_website text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (canonical_domain)
);

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  funder_id uuid REFERENCES funders(id) ON DELETE SET NULL,
  external_id text,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 240),
  summary text NOT NULL DEFAULT '',
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  application_url text CHECK (application_url IS NULL OR application_url ~ '^https://'),
  status text NOT NULL DEFAULT 'unverified'
    CHECK (status IN ('unverified', 'open', 'upcoming', 'closed', 'paused', 'archived')),
  verification_status text NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'verified', 'stale', 'disputed')),
  last_verified_at timestamptz,
  next_review_at timestamptz,
  deadline_at timestamptz,
  currency char(3),
  amount_min numeric(18,2) CHECK (amount_min IS NULL OR amount_min >= 0),
  amount_max numeric(18,2) CHECK (amount_max IS NULL OR amount_max >= 0),
  eligibility_rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  themes text[] NOT NULL DEFAULT '{}',
  applicant_types text[] NOT NULL DEFAULT '{}',
  source_fingerprint text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_min IS NULL OR amount_max IS NULL OR amount_max >= amount_min),
  CHECK (verification_status <> 'verified' OR last_verified_at IS NOT NULL),
  UNIQUE (funder_id, external_id)
);

CREATE INDEX opportunities_status_deadline_idx ON opportunities(status, deadline_at);
CREATE INDEX opportunities_review_idx ON opportunities(next_review_at)
  WHERE verification_status IN ('unverified', 'stale');
CREATE INDEX opportunities_themes_gin_idx ON opportunities USING gin(themes);

-- Immutable source snapshots preserve what was actually reviewed at a point in time.
CREATE TABLE opportunity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  extracted_content jsonb NOT NULL,
  extraction_version text NOT NULL,
  UNIQUE (opportunity_id, content_hash)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  description text NOT NULL DEFAULT '',
  applicant_type text,
  country_code char(2),
  themes text[] NOT NULL DEFAULT '{}',
  open_source boolean NOT NULL DEFAULT false,
  license_spdx text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE project_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  evidence_type text NOT NULL CHECK (length(trim(evidence_type)) BETWEEN 1 AND 60),
  title text NOT NULL DEFAULT '',
  reference_url text NOT NULL CHECK (reference_url ~ '^https://'),
  content_hash text,
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES projects(organization_id, id) ON DELETE CASCADE,
  UNIQUE (project_id, reference_url)
);

CREATE TABLE match_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  algorithm_version text NOT NULL,
  input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^[a-f0-9]{64}$'),
  results jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id)
    REFERENCES projects(organization_id, id) ON DELETE CASCADE
);

-- Tenant identity and organization membership are checked inside PostgreSQL.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_self_read ON organization_memberships
  FOR SELECT
  USING (principal_id = current_setting('app.principal_id', true));
CREATE POLICY organizations_member_read ON organizations
  FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM organization_memberships membership
    WHERE membership.organization_id = organizations.id
      AND membership.principal_id = current_setting('app.principal_id', true)
  ));

-- Tenant tables are protected in the database, not only in application query code.
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE match_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
ALTER TABLE project_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE match_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY projects_tenant_isolation ON projects
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);

CREATE POLICY project_evidence_tenant_isolation ON project_evidence
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);

CREATE POLICY match_runs_tenant_isolation ON match_runs
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);

COMMIT;
