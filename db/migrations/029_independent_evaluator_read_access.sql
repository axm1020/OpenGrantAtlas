-- Allow appointed independent evaluators to inspect only workspaces whose
-- latest authorization from both parties agrees on the same appointment snapshot.
CREATE POLICY coalition_workspace_authorized_evaluator_read
 ON coalition_execution_workspaces FOR SELECT USING (
  EXISTS (
   SELECT 1 FROM (
    SELECT DISTINCT ON (authorizing_organization_id)
      authorizing_organization_id, action, appointment_snapshot_sha256
    FROM coalition_execution_evaluator_authorization_events a
    WHERE a.workspace_id = coalition_execution_workspaces.id
      AND a.evaluator_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    ORDER BY authorizing_organization_id, created_at DESC, id DESC
   ) latest
   WHERE latest.action = 'authorized'
   GROUP BY latest.appointment_snapshot_sha256
   HAVING count(DISTINCT latest.authorizing_organization_id) = 2
  )
 );
CREATE POLICY coalition_evidence_authorized_evaluator_read
 ON coalition_execution_evidence FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id)
 );
CREATE POLICY coalition_outcome_authorized_evaluator_read
 ON coalition_execution_outcomes FOR SELECT USING (
  EXISTS (SELECT 1 FROM coalition_execution_workspaces w WHERE w.id = workspace_id)
 );
