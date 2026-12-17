# Architecture

## Runtime

The initial runtime uses Node.js built-in modules and has no third-party runtime dependencies. The HTTP layer is deliberately small; domain logic is isolated in modules.

## Components

- `validation.js`: allowlist-based project input validation and evidence URL checks.
- `matching.js`: deterministic, explainable project-fit score.
- `store.js`: atomic JSON persistence for curated opportunities.
- `server.js`: HTTP routing, request limits, rate limiting, security headers, static asset serving.

## Trust boundaries

1. Browser input is untrusted. Unknown fields are discarded.
2. Browser-provided verification flags are never authoritative.
3. Geography and programme eligibility remain manual review items until a server-side evidence verification process exists.
4. Opportunity writes are disabled until authenticated maintainer roles and an immutable audit trail are available.
5. Official source URLs must use HTTPS.

## Planned production evolution

1. Replace JSON persistence with PostgreSQL migrations and transactional writes.
2. Add OIDC authentication, organization membership, and tenant-scoped authorization.
3. Add a source ingestion queue with per-source adapters, snapshots, checksums, and human review.
4. Add append-only audit events and versioned opportunity records.
5. Add background deadline monitoring and notification delivery.
6. Add observability, backups, restore drills, and deployment hardening.