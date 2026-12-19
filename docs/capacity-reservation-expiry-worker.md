# Partner capacity reservation expiry worker

The expiry worker appends the existing `expired` lifecycle event for overdue reservations whose latest event is `requested` or `provider_approved`. It does not update or delete ledger rows, impersonate a global system actor, or bypass tenant RLS. Every transition runs through the normal tenant-scoped repository method and therefore retains membership checks and the organization audit chain.

## Runtime identity and scope

Provision a dedicated, non-human OIDC subject as an `owner` or `admin` member of each organization it is configured to process. Configure:

- `DATABASE_URL`: PostgreSQL runtime connection string using the normal restricted runtime role.
- `CAPACITY_EXPIRY_WORKER_PRINCIPAL_ID`: exact subject identifier for that dedicated worker principal.
- `CAPACITY_EXPIRY_WORKER_ORGANIZATION_IDS`: comma-separated UUIDs for organizations where the worker has explicit membership.

The worker processes each configured organization as its own tenant context. Missing membership fails closed; do not grant BYPASSRLS or table ownership to the runtime role.

## Execution

- One pass: `npm run capacity-reservations:expire`
- Long-running poller: `npm run capacity-reservations:expiry-worker`

Run the poller under a process supervisor, or schedule the one-pass command at a short interval. Multiple instances are safe to run: the repository's transaction locks, idempotency key, lifecycle trigger, and append-only ledger arbitrate concurrent attempts. Monitor stderr and process exit status. This worker does not perform production deployment or provision identities/permissions.
