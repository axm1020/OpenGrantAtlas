-- Tenant-owned partner identity and immutable conflict disclosures.
-- Discovery is opt-in; private organization data is never exposed through a global directory.

CREATE TABLE partner_profiles (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  public_name text NOT NULL CHECK (length(trim(public_name)) BETWEEN 1 AND 160),
  legal_name text CHECK (legal_name IS NULL OR length(trim(legal_name)) BETWEEN 1 AND 200),
  website_url text CHECK (website_url IS NULL OR website_url ~ '^https://'),
  sectors text[] NOT NULL DEFAULT '{}',
  geographies text[] NOT NULL DEFAULT '{}',
  capabilities text[] NOT NULL DEFAULT '{}',
  network_visibility text NOT NULL DEFAULT 'private'
    CHECK (network_visibility IN ('private', 'discoverable')),
  verification_status text NOT NULL DEFAULT 'pending_review'
    CHECK (verification_status IN ('unverified', 'pending_review', 'verified', 'rejected', 'stale')),
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 50),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  updated_by text NOT NULL CHECK (length(trim(updated_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(sectors) <= 50),
  CHECK (cardinality(geographies) <= 100),
  CHECK (cardinality(capabilities) <= 100),
  CHECK (array_position(sectors, '') IS NULL),
  CHECK (array_position(geographies, '') IS NULL),
  CHECK (array_position(capabilities, '') IS NULL)
);


CREATE FUNCTION reset_partner_profile_verification() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
BEGIN
  IF OLD.public_name IS DISTINCT FROM NEW.public_name
     OR OLD.legal_name IS DISTINCT FROM NEW.legal_name
     OR OLD.website_url IS DISTINCT FROM NEW.website_url
     OR OLD.sectors IS DISTINCT FROM NEW.sectors
     OR OLD.geographies IS DISTINCT FROM NEW.geographies
     OR OLD.capabilities IS DISTINCT FROM NEW.capabilities
     OR OLD.evidence IS DISTINCT FROM NEW.evidence THEN
    NEW.verification_status := ''pending_review'';
  END IF;
  RETURN NEW;
END;
';

CREATE TRIGGER partner_profile_material_change_requires_review
  BEFORE UPDATE OF public_name, legal_name, website_url, sectors, geographies,
    capabilities, evidence ON partner_profiles
  FOR EACH ROW EXECUTE FUNCTION reset_partner_profile_verification();

CREATE INDEX partner_profiles_discovery_idx
  ON partner_profiles (verification_status, public_name)
  WHERE network_visibility = 'discoverable';

ALTER TABLE partner_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_profiles_tenant_read ON partner_profiles
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_profiles.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY partner_profiles_admin_insert ON partner_profiles
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND updated_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_profiles.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE POLICY partner_profiles_admin_update ON partner_profiles
  FOR UPDATE USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_profiles.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  ) WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND updated_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_profiles.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE TABLE partner_conflict_disclosure_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  counterparty_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  conflict_type text NOT NULL CHECK (conflict_type IN (
    'financial_interest', 'ownership_or_control', 'family_or_personal',
    'employment_or_governance', 'prior_contract', 'competitive_interest', 'other'
  )),
  relationship_description text NOT NULL
    CHECK (length(trim(relationship_description)) BETWEEN 20 AND 2000),
  disposition text NOT NULL CHECK (disposition IN ('declared', 'mitigated', 'recused', 'cleared')),
  valid_until timestamptz,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (organization_id <> counterparty_organization_id)
);

CREATE INDEX partner_conflict_disclosure_tenant_idx
  ON partner_conflict_disclosure_events(organization_id, counterparty_organization_id, created_at DESC, id);

ALTER TABLE partner_conflict_disclosure_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_conflict_disclosure_events FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_conflict_disclosure_tenant_read ON partner_conflict_disclosure_events
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_conflict_disclosure_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE POLICY partner_conflict_disclosure_admin_insert ON partner_conflict_disclosure_events
  FOR INSERT WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = partner_conflict_disclosure_events.organization_id
         AND m.principal_id = current_setting('app.principal_id', true)
         AND m.role IN ('owner', 'admin')
    )
  );

CREATE FUNCTION reject_partner_conflict_disclosure_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''partner_conflict_disclosure_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER partner_conflict_disclosure_events_immutable
  BEFORE UPDATE OR DELETE ON partner_conflict_disclosure_events
  FOR EACH ROW EXECUTE FUNCTION reject_partner_conflict_disclosure_mutation();

-- Keep base-table access tenant-private. Expose a deliberately reduced public projection.
CREATE VIEW partner_directory_public WITH (security_barrier = true) AS
SELECT organization_id, public_name, website_url, sectors, geographies,
       capabilities, verification_status, updated_at
  FROM partner_profiles
 WHERE network_visibility = 'discoverable'
   AND verification_status = 'verified';

CREATE INDEX partner_profiles_sectors_gin_idx ON partner_profiles USING gin(sectors);
CREATE INDEX partner_profiles_geographies_gin_idx ON partner_profiles USING gin(geographies);
CREATE INDEX partner_profiles_capabilities_gin_idx ON partner_profiles USING gin(capabilities);


-- Independent partner verification is performed only by the curator role.
CREATE TABLE partner_profile_verification_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES partner_profiles(organization_id) ON DELETE RESTRICT,
  reviewer_principal_id text NOT NULL CHECK (length(trim(reviewer_principal_id)) BETWEEN 1 AND 255),
  decision text NOT NULL CHECK (decision IN ('verified', 'rejected', 'revoked')),
  profile_fingerprint text NOT NULL CHECK (profile_fingerprint ~ '^[a-f0-9]{64} CHECK (length(trim(note)) BETWEEN 1 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX partner_profile_verification_queue_idx
  ON partner_profiles(updated_at, organization_id)
  WHERE verification_status = 'pending_review';

CREATE INDEX partner_profile_verification_history_idx
  ON partner_profile_verification_events(organization_id, created_at DESC, id DESC);

ALTER TABLE partner_profile_verification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_profile_verification_events FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_profile_verification_reviewer_read ON partner_profile_verification_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY partner_profile_verification_tenant_admin_read ON partner_profile_verification_events
  FOR SELECT USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = partner_profile_verification_events.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin')
    )
  );
CREATE POLICY partner_profile_verification_reviewer_insert ON partner_profile_verification_events
  FOR INSERT WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    AND reviewer_principal_id = current_setting('app.reviewer_principal_id', true)
  );

CREATE POLICY partner_profiles_reviewer_read ON partner_profiles
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY partner_profiles_reviewer_update ON partner_profiles
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE FUNCTION reject_partner_profile_verification_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''partner_profile_verification_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER partner_profile_verification_events_immutable
  BEFORE UPDATE OR DELETE ON partner_profile_verification_events
  FOR EACH ROW EXECUTE FUNCTION reject_partner_profile_verification_mutation();
),
  profile_snapshot jsonb NOT NULL CHECK (jsonb_typeof(profile_snapshot) = 'object'),
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX partner_profile_verification_queue_idx
  ON partner_profiles(updated_at, organization_id)
  WHERE verification_status = 'pending_review';

CREATE INDEX partner_profile_verification_history_idx
  ON partner_profile_verification_events(organization_id, created_at DESC, id DESC);

ALTER TABLE partner_profile_verification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_profile_verification_events FORCE ROW LEVEL SECURITY;

CREATE POLICY partner_profile_verification_reviewer_read ON partner_profile_verification_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY partner_profile_verification_reviewer_insert ON partner_profile_verification_events
  FOR INSERT WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    AND reviewer_principal_id = current_setting('app.reviewer_principal_id', true)
  );

CREATE POLICY partner_profiles_reviewer_read ON partner_profiles
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY partner_profiles_reviewer_update ON partner_profiles
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE FUNCTION reject_partner_profile_verification_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''partner_profile_verification_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';

CREATE TRIGGER partner_profile_verification_events_immutable
  BEFORE UPDATE OR DELETE ON partner_profile_verification_events
  FOR EACH ROW EXECUTE FUNCTION reject_partner_profile_verification_mutation();
