# Product roadmap

This roadmap describes implementation status in the repository, not a promise of production readiness.

## Foundation — implemented in code

- [x] Curated opportunity catalogue with official HTTPS source links.
- [x] Explainable project-fit scoring with explicit legal/geographic blockers.
- [x] Bounded search, status, verification, source-health, applicant-type, and inclusive deadline-range filtering with pagination and deterministic sorting.
- [x] Atomic JSON persistence for the default catalogue.
- [x] PostgreSQL schema and tenant-aware persistence adapter.
- [x] PostgreSQL-backed public catalogue listing, detail, and matching paths.
- [x] Transactional curated-catalogue importer with source fingerprints and immutable snapshots.
- [x] SSRF-resistant official-source reachability monitor with immutable HTTP response snapshots.
- [x] OIDC RS256 token verification and tenant project API routes.
- [x] Database row-level security policies and least-privilege runtime role bootstrap.
- [x] Checksummed, advisory-locked, transactional migration runner.
- [x] Project and catalogue fingerprints for persisted match runs.
- [x] Tenant audit timeline with transactional, hash-chained append-only events.
- [x] PostgreSQL readiness guard for superuser, BYPASSRLS, and protected-table ownership.
- [x] Unit, contract, and HTTP process-level tests added to CI.

## Next release gate — required before production tenant data

1. Enable the scheduled source monitor only after a dedicated database maintenance secret and activation flag are configured.
2. Apply migrations to a disposable PostgreSQL instance and run real cross-tenant isolation tests.
3. Provision OIDC issuer/audience/JWKS and a first organization owner through a controlled bootstrap procedure.
4. Verify runtime grants with a non-owner, non-superuser, non-BYPASSRLS database login.
5. Validate audit-chain continuity and immutable trigger behavior against a real PostgreSQL instance.
6. Add backup/restore drills and database connection/timeout monitoring.
7. Expand matching beyond the current 5,000-record safety cap using versioned, database-side scoring.

## Funding intelligence

- Source adapters for funders and official programme pages.
- Reachability monitor is implemented; semantic extraction and human verification remain separate release gates.
- Scheduled refresh jobs with conditional requests, content fingerprints, and immutable snapshots.
- Human review queue for changed, ambiguous, or conflicting source content.
- Explicit verification expiry and stale-record transitions.
- Deadline and programme-change notifications.
- Source health, freshness, and extraction-quality dashboards.

## Enterprise capabilities

- Organization onboarding and owner/member administration.
- Fine-grained roles, audit export, retention controls, and data export/deletion workflows.
- Distributed rate limiting, centralized logs, traces, and service-level metrics.
- Multi-region backup strategy, restore testing, and operational runbooks.
- Public API keys, quotas, usage metering, billing, and subscription entitlements.

## Release principle

Do not market a roadmap item as shipped until code, automated tests, operational configuration, and deployment evidence all exist.
