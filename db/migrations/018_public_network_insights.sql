CREATE FUNCTION is_public_shared_need(source_org uuid, target_need uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
  SELECT EXISTS (
    SELECT 1
      FROM need_sharing_consent_current c
     WHERE c.source_organization_id = source_org
       AND c.need_id = target_need
       AND c.sharing_scope = ''public''
       AND c.action = ''granted''
       AND c.expires_at > now()
       AND EXISTS (
         SELECT 1 FROM organization_memberships m
          WHERE m.organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid
            AND m.principal_id = current_setting(''app.principal_id'', true)
       )
  );
';
REVOKE ALL ON FUNCTION is_public_shared_need(uuid, uuid) FROM PUBLIC;
