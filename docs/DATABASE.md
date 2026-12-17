# PostgreSQL data layer

## Runtime adapter

`src/postgres-store.js` provides a parameterized PostgreSQL adapter for the global opportunity catalogue and tenant-owned projects, evidence, and immutable match runs.

Set `DATABASE_URL` and install dependencies before running migrations:

```bash
npm ci
npm run db:migrate
```

The migration runner uses a PostgreSQL advisory lock, records SHA-256 checksums, and refuses to silently accept edits to an already-applied migration.

## Tenant transaction boundary

Every tenant operation runs in one checked-out connection and one transaction. The adapter sets both identity values with transaction-local `set_config(..., true)`, checks the principal's membership and role, performs the operation, and commits or rolls back before releasing the connection. SQL statements are parameterized.

Database row policies independently verify both the organization context and a matching membership for the current principal. Read access is available to members; project and evidence writes require owner/admin/editor; project deletion is restricted to owner/admin. Match runs are append-only through the adapter's contract.

## Deployment requirements

- Use a dedicated runtime database role that is not a superuser, does not own protected tables, and has no `BYPASSRLS` attribute.
- Keep migration credentials separate from runtime credentials. The migration role may own schema objects; the runtime role must receive only required table and sequence privileges.
- Never set `app.principal_id` from an unverified request field. It must come from a verified identity-provider subject.
- Never treat an organization UUID as proof of membership.
- Provision the first organization owner through a controlled administrative/bootstrap workflow; membership administration is not exposed by the public API.
- Keep `DATABASE_URL` in the deployment secret manager. Do not commit credentials.
- Configure TLS verification and managed PostgreSQL backups before production use.

## Current integration boundary

The JSON-backed HTTP server remains the default runtime until an identity provider, organization bootstrap workflow, runtime database role grants, and production configuration are supplied and exercised in deployment. The adapter and migrations are implemented as a separate, testable foundation; no live database is claimed to be connected.
