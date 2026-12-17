# PostgreSQL data foundation

The first migration in `db/migrations` defines the relational data model planned for the next persistence adapter.

## Design boundaries

- Funding opportunities and funder records are global catalogue data.
- Organizations, projects, project evidence, and match runs are tenant-owned.
- Organization membership roles are explicit; identity credentials remain with an external identity provider.
- Opportunity status and verification status are separate. A programme can be open while its source evidence is stale, and a high match score never establishes legal eligibility.
- Source snapshots are immutable and content-addressed so later ingestion can explain which source version informed a record.
- Tenant-owned tables use PostgreSQL row-level security keyed by the transaction-local `app.organization_id` setting.

## Required application transaction contract

Before querying tenant-owned rows, the application must:

1. Authenticate the principal using a trusted identity provider.
2. Resolve and authorize the principal's organization membership and role.
3. Begin a database transaction.
4. Set `app.principal_id` and `app.organization_id` with transaction-local `SET LOCAL` statements using values derived from the verified identity and membership.
5. Perform all tenant-scoped reads and writes in that transaction.
6. Commit or roll back before returning the connection to the pool.

Never accept an organization ID from an untrusted request body as authorization. The principal and organization contexts must be derived from the authenticated principal's verified membership. Membership reads are constrained to the current principal; membership administration must use a separately authorized service path.

## Deployment status

This is a schema foundation only. The current application still uses the JSON-backed store. No PostgreSQL connection, migration runner, authentication provider, or production tenant enforcement is active until the adapter and transaction contract are implemented and tested.
