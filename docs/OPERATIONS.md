# Production Operations Runbook

This runbook describes safe operation of OpenGrant Atlas. It is an operational
checklist, not evidence that a production environment has been provisioned or
deployed.

## Runtime modes

- `STORAGE_DRIVER=json` uses the local JSON catalogue store. Tenant and curator
  APIs are unavailable in this mode.
- `STORAGE_DRIVER=postgres` enables the PostgreSQL catalogue and tenant APIs.
  Configure `DATABASE_URL` with a dedicated runtime role that is neither a
  superuser, a table owner, nor granted `BYPASSRLS`.
- Curator endpoints additionally require `DATABASE_REVIEW_URL` using the
  dedicated `opengrant_reviewer` role, OIDC configuration, and an exact
  `SOURCE_REVIEWER_SUBJECTS` allowlist.

Never reuse a migration/owner credential as an application runtime credential.
Keep database URLs and OIDC secrets in the deployment platform's secret store;
do not commit them to the repository, build artifacts, logs, or support tickets.

## Required configuration

| Variable | Purpose | Operational rule |
| --- | --- | --- |
| `STORAGE_DRIVER` | `json` or `postgres` | Set deliberately; do not rely on an implicit production default. |
| `DATABASE_URL` | Catalogue and tenant PostgreSQL pool | Use a least-privilege runtime role. |
| `DATABASE_REVIEW_URL` | Curator review pool | Use only the dedicated reviewer role and grant set. |
| `OIDC_ISSUER` | Expected token issuer | Must be the exact HTTPS issuer configured at the identity provider. |
| `OIDC_AUDIENCE` | Expected token audience | Must match the API audience; never accept arbitrary audiences. |
| `OIDC_JWKS_URL` | Signing-key discovery endpoint | Use the trusted HTTPS JWKS endpoint. |
| `SOURCE_REVIEWER_SUBJECTS` | Exact curator subject allowlist | Keep empty until named reviewers are approved; empty fails closed. |
| `TRUSTED_PROXY_IPS` | Exact trusted reverse-proxy IPs | Configure only when behind a proxy; never trust client-controlled ranges. |
| `PG_POOL_MAX` | Main PostgreSQL pool size | Keep within the enforced range of 1–50 and budget connections across replicas. |

## Release preflight

1. Review the change set and migration ordering; do not run unreviewed migrations
   against production.
2. Require CI on the exact candidate commit: supported Node matrix, unit and
   integration tests, OpenAPI validation, and CodeQL.
3. Confirm the deployment image/artifact is built from that exact commit.
4. Confirm secrets are injected at runtime and are absent from the artifact.
5. Confirm PostgreSQL backups and a tested restore procedure exist before any
   schema migration or data import.
6. Apply migrations with a separate privileged migration identity. Do not give
   that identity to the running application.
7. Deploy to a staging environment first and exercise the checks below.
8. Promote only after reviewing staging results and the rollback procedure.

A successful CI run does not prove that production secrets, network access,
database grants, DNS, TLS, or external identity-provider configuration are
correct.

## Health and readiness checks

- `GET /api/health` is a liveness signal only. HTTP 200 does not prove database
  connectivity or tenant API readiness.
- `GET /api/ready` checks the configured storage mode and, in PostgreSQL mode,
  rejects an unsafe runtime database role (superuser, `BYPASSRLS`, or owner of
  protected tenant tables).
- Treat readiness HTTP 503 as a deployment/traffic-gating failure. Inspect the
  response reason and database role configuration; do not bypass the check.
- Exercise one public catalogue read and one authorized tenant read in staging.
  Test curator access separately with an explicitly allowlisted OIDC subject.

## Identity and authorization

- Validate issuer, audience, JWKS URL, signing algorithm, and token subject
  settings with the identity-provider administrator.
- Tenant requests must carry a verified bearer token and
  `x-organization-id`; authorization is based on server-side membership and
  role checks inside the tenant transaction.
- Curator access is independent of tenant membership and requires the exact
  verified OIDC subject to be present in `SOURCE_REVIEWER_SUBJECTS`.
- Never accept a reviewer identity, organization identity, or role from a
  request body as an authorization source.
- Rotate identity-provider signing keys and credentials using the provider's
  documented process; monitor failed authentication and authorization rates.

## Database and tenant isolation

- Keep runtime, curator-review, and migration credentials separate.
- Run the role bootstrap SQL and migrations through a controlled privileged
  process; verify grants after every schema change.
- Preserve row-level security policies and transaction-local tenant context.
  Never introduce tenant queries that bypass `withTenant` or rely on a client
  supplied organization identifier without membership authorization.
- Monitor pool saturation, connection errors, statement timeouts, and migration
  duration. Size aggregate pool limits across all replicas, not per process only.
- Before a migration, take a restorable backup and record the current schema
  version. After migration, verify readiness and critical read/write paths.

## Source monitoring and curator workflow

- Source reachability is not factual verification. A reachable page, HTTP 304,
  or successful fetch must not by itself mark grant facts as verified.
- Review queue decisions change workflow metadata only. They must not be used to
  alter grant amounts, deadlines, eligibility rules, or official source facts.
- Curator decision clients must send the current `expectedSnapshotId` and a
  unique UUID `Idempotency-Key`. On HTTP 409, reload the queue and inspect the
  latest immutable snapshot before retrying with a new key.
- Preserve append-only review history and immutable source snapshots for audit.
  Do not manually edit or delete review events to resolve a workflow issue.

## Network edge and abuse controls

- The built-in fixed-window limiter keeps separate per-process budgets: 60 API
  requests and 300 static-asset requests per client IP per 60-second window.
  Static asset loads therefore cannot consume the API request allowance.
- The built-in limiter remains process-local. In a multi-instance deployment,
  enforce a shared rate limit at the trusted edge/API gateway as well; do not
  treat per-instance limits as an aggregate client quota.
- Set `TRUSTED_PROXY_IPS` to exact proxy addresses only. Incorrect trust
  configuration can make client-IP attribution unreliable.
- Terminate TLS at a controlled edge, restrict direct access to application
  instances, and apply request-size/time limits at the edge as defense in depth.
- Monitor 429, 4xx, and 5xx rates, request latency, and unusual source-review
  decision volume. Avoid logging bearer tokens, database URLs, or raw secrets.

## Backup, restore, and incident response

- Define database backup frequency, retention, encryption, off-site storage,
  recovery-point objective, and recovery-time objective before production use.
- Test restoration into an isolated environment on a recurring schedule. A
  backup that has not been restored successfully is not a proven recovery path.
- Keep catalogue source snapshots and tenant audit records within the approved
  retention policy; protect audit records from application-level mutation.
- For suspected credential exposure, revoke/rotate the affected credential,
  review access logs, and verify database grants before restoring traffic.
- For suspected tenant-isolation failure, restrict affected traffic, preserve
  relevant logs, identify impacted organizations, and do not resume until the
  authorization path and regression tests are verified.
- Record incident timeline, impact, containment, recovery actions, and follow-up
  tests. Do not claim recovery until integrity checks and restore validation pass.

## Rollback principles

- Prefer an application rollback when the schema remains backward compatible.
- Do not automatically reverse destructive migrations. Use a reviewed forward
  repair or a verified restore plan when data shape has changed.
- Preserve audit and source-review history during rollback; never truncate
  append-only records as a shortcut.
- After rollback, verify `/api/ready`, catalogue reads, tenant isolation, and
  curator authorization before reopening traffic.
