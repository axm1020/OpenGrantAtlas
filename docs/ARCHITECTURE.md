# Architecture

## Runtime topology

OpenGrant Atlas currently has two persistence boundaries:

- **Opportunity catalogue:** the default HTTP runtime reads and writes curated catalogue records through the atomic JSON store. Search, filtering, and pagination are bounded server-side.
- **Tenant workspace:** an optional PostgreSQL adapter provides tenant-scoped organizations, projects, evidence, and match history. It activates only when `STORAGE_DRIVER=postgres` is configured with PostgreSQL and OIDC settings.

The tenant API is integrated into the HTTP server, but the catalogue is not yet migrated from JSON to PostgreSQL. No live database deployment is assumed.

## Application modules

- `src/server.js`: HTTP routing, request IDs, body limits, rate limiting, static asset serving, optional tenant API.
- `src/validation.js`: allowlist-based project input validation and HTTPS evidence checks.
- `src/matching.js`: deterministic, explainable project-fit score; legal and geographic eligibility are not inferred.
- `src/query.js`: bounded catalogue search, status filters, and pagination.
- `src/store.js`: serialized atomic JSON persistence for curated opportunity records.
- `src/postgres-store.js`: parameterized PostgreSQL access, transaction-local tenant context, role checks, evidence storage, match history, and hash-chained audit events.
- `src/oidc.js`: RS256 JWT verification against an HTTPS JWKS endpoint with exact issuer/audience checks.
- `src/migrate.js`: advisory-locked, checksummed, transactional schema migration runner.
- `db/migrations`: relational schema, row-level tenant policies, and match catalogue fingerprints.
- `db/bootstrap/runtime-role.sql`: separate least-privilege runtime role bootstrap.
- `public/`: responsive catalogue and project-fit interface.

## Tenant request flow

1. The client presents a bearer access token and selects an organization using `x-organization-id`.
2. The server verifies the token signature, issuer, audience, expiry, and subject using the configured OIDC JWKS.
3. The PostgreSQL adapter opens a transaction and sets principal and organization context transaction-locally.
4. The adapter verifies organization membership and required role.
5. PostgreSQL row-level security independently checks membership and role for protected rows.
6. The operation commits or rolls back before the connection returns to the pool.

The organization header is only a selector. It is never treated as proof of membership.

## Match provenance

The matcher returns criterion-level reasons and explicit review blockers. Persisted tenant match runs record:

- the algorithm version;
- a SHA-256 fingerprint of the project input;
- a SHA-256 fingerprint of the opportunity catalogue state used;
- the resulting match rows. Project creation, evidence additions, and matching operations append a per-organization audit event in the same transaction.

A match score is a prioritisation aid, not a legal eligibility decision or funding prediction.

## Trust boundaries

1. Browser input is untrusted; unknown project fields are discarded.
2. Browser-provided verification flags are never authoritative.
3. Geography and legal eligibility remain manual review items until a trusted verification process exists.
4. Official source and evidence URLs must use HTTPS.
5. Tenant access requires a verified identity and a database-verified organization membership.
6. The runtime database role must not own protected tables or bypass RLS.
7. Opportunity write endpoints remain disabled until maintainer authentication and an audit workflow are implemented.

## Known architecture gaps

- The catalogue still uses JSON by default and is not suitable for multi-instance concurrent writes.
- PostgreSQL catalogue migration and live database integration tests are not complete.
- Organization creation and first-owner provisioning require a controlled administrative workflow.
- Append-only audit events are not yet implemented.
- Source ingestion, source snapshots, review scheduling, deadline alerts, notifications, billing, distributed rate limiting, and centralized observability remain future work.
