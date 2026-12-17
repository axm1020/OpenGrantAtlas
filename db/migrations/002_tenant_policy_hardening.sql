-- Strengthen tenant policies: a tenant UUID alone is never authorization.
BEGIN;

DROP POLICY projects_tenant_isolation ON projects;
DROP POLICY project_evidence_tenant_isolation ON project_evidence;
DROP POLICY match_runs_tenant_isolation ON match_runs;

CREATE POLICY projects_member_read ON projects
  FOR SELECT
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = projects.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY projects_member_insert ON projects
  FOR INSERT
  WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = projects.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  );

CREATE POLICY projects_member_update ON projects
  FOR UPDATE
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = projects.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  )
  WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = projects.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  );

CREATE POLICY projects_admin_delete ON projects
  FOR DELETE
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = projects.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin')
    )
  );

CREATE POLICY evidence_member_read ON project_evidence
  FOR SELECT
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = project_evidence.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY evidence_editor_insert ON project_evidence
  FOR INSERT
  WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = project_evidence.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  );

CREATE POLICY match_runs_member_read ON match_runs
  FOR SELECT
  USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = match_runs.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
    )
  );

CREATE POLICY match_runs_member_insert ON match_runs
  FOR INSERT
  WITH CHECK (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (
      SELECT 1 FROM organization_memberships membership
       WHERE membership.organization_id = match_runs.organization_id
         AND membership.principal_id = current_setting('app.principal_id', true)
         AND membership.role IN ('owner', 'admin', 'editor')
    )
  );

COMMIT;
