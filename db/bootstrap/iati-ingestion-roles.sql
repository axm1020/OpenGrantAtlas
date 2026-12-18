-- Run after migration 027 as a database administrator using psql.
-- Example:
-- psql "$DATABASE_ADMIN_URL" \
--   -v worker_login='opengrant_iati_worker_login' \
--   -v admin_login='opengrant_iati_admin_login' \
--   -f db/bootstrap/iati-ingestion-roles.sql
--
-- The capability roles are NOLOGIN and own no application tables. Dedicated
-- login roles inherit exactly one capability role each; never reuse the web
-- application's tenant runtime login for ingestion.

\if :{?worker_login}
\else
  \echo 'worker_login is required'
  \quit
\endif

\if :{?admin_login}
\else
  \echo 'admin_login is required'
  \quit
\endif

GRANT opengrant_ingestion_worker TO :"worker_login";
GRANT opengrant_ingestion_admin TO :"admin_login";
