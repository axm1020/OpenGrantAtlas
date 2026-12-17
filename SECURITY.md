# Security

Report vulnerabilities privately to the repository owner before public disclosure. Do not include live credentials, access tokens, or customer data in reports.

## Implemented controls

- Bounded JSON request bodies and strict project input allowlisting.
- HTTPS-only evidence references.
- Browser-supplied geography verification is ignored; legal/geographic eligibility remains a manual review blocker.
- Static path traversal and symlink escape checks.
- Security response headers, request correlation IDs, and bounded in-memory IP rate limiting.
- GitHub Actions dependencies are pinned to immutable commit SHAs; Dependabot checks workflow dependencies weekly.
- Optional OIDC bearer-token verification using HTTPS JWKS, RS256 signatures, exact issuer/audience checks, expiry validation, and bounded subjects.
- Optional PostgreSQL tenant persistence with transaction-local principal/organization context.
- PostgreSQL row-level security checks organization membership and role for tenant reads and writes.
- Separate least-privilege runtime database role bootstrap; runtime role is non-login, non-owner, and must not bypass RLS.
- Checksummed, advisory-locked, transactionally applied database migrations.
- Match history stores algorithm version, project-input fingerprint, and catalogue fingerprint.
- Tenant mutations append hash-chained audit events in the same transaction; database triggers enforce sequence continuity and reject update/delete operations.
- CI provisions an ephemeral PostgreSQL 16 service and runs real database integration tests for RLS, pooled-connection tenant isolation, runtime-role restrictions, source-monitor permissions, and audit-chain integrity.

## Deployment requirements

- The default deployment remains JSON-backed. Tenant API routes activate only with `STORAGE_DRIVER=postgres` and valid OIDC/PostgreSQL configuration.
- Run database migrations with a privileged migration identity, then use a separate runtime login granted the `opengrant_runtime` role.
- The runtime login must not own protected tables, be a superuser, or have `BYPASSRLS`.
- Provision the first organization owner through a controlled administrative/bootstrap workflow. Membership administration is intentionally not exposed by the public API.
- Keep secrets in a deployment secret manager and use TLS verification for managed PostgreSQL.
- Configure managed backups, restore drills, production monitoring, and centralized rate limiting before production tenant traffic.

## Known limitations

- The JSON-backed opportunity catalogue remains the default and is not suitable for multi-instance concurrent writes.
- No identity-provider tenant provisioning UI, maintainer catalogue write API, semantic source extraction/review pipeline, deadline notification pipeline, billing, or distributed rate limiter is included yet.
- PostgreSQL integration tests run against an ephemeral CI database; no production database, identity provider, or deployment environment is claimed to be connected or validated.
- No independent penetration test or security certification is claimed. Audit hash chaining is tamper-evident for the configured runtime path; privileged database administrators remain within the trusted computing boundary.
