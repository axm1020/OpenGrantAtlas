-- Avoid policy recursion between evaluator authorization and workspace visibility.
DROP POLICY coalition_evaluator_authorization_party_read
 ON coalition_execution_evaluator_authorization_events;
CREATE POLICY coalition_evaluator_authorization_party_read
 ON coalition_execution_evaluator_authorization_events FOR SELECT USING (
  authorizing_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
  OR evaluator_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
);
