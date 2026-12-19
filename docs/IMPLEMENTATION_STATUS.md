# Implementation Status

**Reviewed:** 2026-12-18  
**Baseline:** `1d6d040894ae69a79ce639005923234caaad3c0a`  
**Purpose:** A code-backed status ledger. This document distinguishes implemented repository capabilities from externally provisioned and production-validated services.

## Product boundary

OpenGrantAtlas is **The Unfunded Opportunity Exchange**. Its strategic workflow is:

`unfunded need → evidence and consent → opportunity candidate and revision → partner discovery and negotiation → funder engagement and commitment → delivery → independently reviewed outcomes`.

The legacy public landing page still primarily presents the opportunity catalogue and project matcher. That interface is not a complete representation of the exchange capabilities listed below.

## Implemented in the repository

| Domain | Implemented capability | Boundary that remains important |
| --- | --- | --- |
| Opportunity catalogue | Official-source records, filtering, pagination, verification and source-health states | A reachable source is not factual verification; PostgreSQL catalogue matching remains bounded |
| Need intelligence | Tenant-scoped need submission/listing, readiness assessment, evidence review and consent-aware sharing | Requires configured PostgreSQL and OIDC; no self-service identity onboarding |
| Demand analytics | Fixed-scope aggregate public-demand insights with a minimum cohort and coarse rollups | Broader analytics require disclosure and temporal-differencing review |
| Opportunity formation | Evidence-ranked candidate generation and persistent candidate revisions | A candidate is not a project, award, or permission to contact participants |
| Candidate governance | Originator approvals, immutable revision snapshots, source-set amendments and supersession controls | Approval must remain bound to the exact revision and active consent |
| Partner network | Private-by-default partner profiles, opt-in discovery, independent verification and conflict declarations | Discovery is not consent, procurement approval, availability, or endorsement |
| Partner capacity | Time-bounded declarations plus a separate append-only reservation lifecycle with provider approval, requester confirmation, release, expiry and consumption events | Reservation code is not a production commitment until migrations and bilateral flows pass staging concurrency and recovery tests |
| Partner engagement | Candidate-bound invitations, bilateral acceptance/owner confirmation and structured scope negotiation | Acceptance is not a signed legal contract or delivery start |
| Funder lifecycle | Separate funder interest, diligence, indicative terms, formal commitment, agreement and disbursement records | The platform records evidence; it does not transfer funds or independently authenticate bank documents |
| Coalition execution | Agreement-bound workspaces, milestones, state transitions, evidence review and outcome observations | Reported outcomes are not independently verified impact |
| Independent evaluation | Dual-party evaluator authorization, independent evaluator boundary and evidence-bound verification decisions | Verification does not establish causal attribution or beneficiary-level validation |
| Development-finance data | IATI adapter and scheduled ingestion worker with immutable snapshots and distinct transaction types | Worker is not live until secrets, database roles, source registry and scheduler are provisioned |
| Trust and security | OIDC verification, tenant membership checks, PostgreSQL RLS, least-privilege roles, idempotency, append-only audit and CI PostgreSQL integration tests | No independent penetration test or production identity/database environment is claimed |

## Verified repository state

- PR #59, `fix: prevent false sector matches for incomplete needs`, was merged on 2026-12-18 after both CI matrix jobs (Node 22 and Node 24) and CodeQL completed successfully.
- The fix makes an empty or whitespace-only need category produce zero sector-alignment points rather than a false positive.
- The default public experience remains the catalogue/matcher interface in `public/index.html` and `public/app.js`.
- Tenant APIs require PostgreSQL mode, a verified OIDC bearer token, and an organization context. They are not anonymous public endpoints.
- The IATI scheduler requires deployment secrets and dedicated database roles.
- The operations runbook explicitly requires staging validation, managed backups, a successful restore drill, centralized monitoring, and independent security review before production traffic.

## Not yet delivered as a complete product

1. **Exchange-first frontend:** the first authenticated organization workspace now exposes private needs, consent-authorized shared needs, opportunity candidates, verified discoverable partners, funder engagements, commitments and aggregate network insights; it also supports private need submission. This is an operational first release, not yet a fully guided role-specific workflow UI. Dedicated human review queues and guided role-specific navigation remain outstanding. The workspace now exposes revision-bound originator approval/revocation, scope proposal submission and response, accepted-proposal agreement creation, and separate originator/partner agreement approvals; these are operational forms rather than a fully guided role-specific workflow. The workspace now includes approved execution-workspace listing, milestone creation and lifecycle transitions, evidence-reference submission, outcome reporting, evidence review, evaluator authorization and independent verification forms. These forms use existing tenant APIs; they do not upload or malware-scan files, and reported outcomes remain distinct from independent verification. The workspace now supports capacity declarations and auditable withdrawal, candidate formation/revision/approval, candidate-bound invitation creation, inbox review, partner response and owner confirmation, scope negotiation, bilateral scope agreement approvals, and capacity reservation requests with provider approval, requester confirmation, release and consumption actions.
2. **Identity and onboarding:** real identity-provider integration, organization self-service provisioning, invitations, membership administration and recovery flows.
3. **Secure evidence workspace:** controlled document/object storage, malware scanning, version lifecycle, scoped access grants, expiry and revocation.
4. **Capacity reservation ledger:** the code now includes a separate RLS-protected append-only request/approval/confirmation/release/expiry/consumption ledger, overlap serialization and quantity checks. Staging PostgreSQL migration, concurrent overbooking tests, expiry worker operations and bilateral user acceptance remain release gates.
5. **Institutional administration:** granular role management, audit export, retention policy, data export/deletion and organization settings.
6. **Commercial operations:** usage metering, subscription entitlements, billing, invoices, payment-provider integration and tenant-level quotas.
7. **Global interoperability expansion:** additional official finance datasets and governed mappings to complementary reporting standards; every mapping must preserve source provenance and avoid treating commitments as open funding.
8. **Operational proof:** deployed staging environment, real OIDC and managed PostgreSQL validation, backup/restore evidence, load tests, centralized observability and independent penetration testing.

## Release gates

A capability is not production-ready merely because its source code or CI test exists. Mark a release gate complete only when all applicable evidence is available:

- code and database constraints;
- API contract and authorization tests;
- unit and integration tests on supported runtimes;
- staging exercise against provisioned external services;
- migration, rollback and restore evidence;
- monitoring, alerting and incident runbook;
- security review and performance evidence for the intended scale.

## Immediate engineering sequence

1. Complete guided candidate formation/review queues and role-aware workflow navigation; the current workspace exposes the underlying revision-bound approval and scope-negotiation actions.
2. Validate the implemented capacity reservation ledger against staging PostgreSQL, including concurrent overbooking, tenant isolation, provider withdrawal, expiry, release and consumption recovery.
3. Complete identity and organization onboarding with controlled owner provisioning and auditable membership changes.
4. Add secure evidence object storage and purpose-bound, expiring access.
5. Deliver institutional administration and commercial metering/billing.
6. Expand global finance interoperability only with field-level provenance, currency/transaction semantics and human review where facts are uncertain.
7. Validate the complete need-to-outcome lifecycle in staging and complete operational/security release gates.

## External interoperability signals informing the roadmap

The December 2026 IATI Members' Assembly highlighted data quality, country-level data use and interoperability with other development-finance systems. IATI and TOSSD/OECD work is moving toward stronger cross-system mappings. OpenGrantAtlas should therefore prioritize a provenance-preserving interoperability layer rather than building another isolated funding-data silo.

The OECD's October 2026 work on data spaces also reinforces federated governance, standards-based interoperability, participant control over data use and viable value-added services. These are architectural considerations, not evidence that OpenGrantAtlas is already certified as a data space.
\n\n## Capacity reservation implementation note\n\nThe capacity reservation API is separate from capacity declarations. Cross-tenant requests are accepted only against the verified, discoverable, explicitly shared capacity projection. The database serializes requests per declaration, checks overlapping quantities, requires provider approval followed by requester confirmation, and preserves lifecycle events as append-only records. Pending holds stop counting after their expiry; confirmed and consumed quantities continue to count over overlapping windows. The migration has not been applied to a live database, and no production availability or reservation is claimed.\n

## Coalition execution workspace interface

The authenticated workspace exposes the existing coalition execution API lifecycle: approved workspace listing, milestone creation and state transitions, evidence reference submission with SHA-256 metadata, outcome observations linked to evidence, evidence review decisions, evaluator authorization/revocation and independent verification decisions. The interface does not claim to provide secure document storage or upload; the referenced evidence remains external until the separate object-storage and malware-scanning release gate is delivered. No outcome is labelled verified unless an authorized independent evaluator records the evidence-bound verification decision.


## HTTP server decomposition (2026-12-19)

The HTTP entrypoint now delegates tenant route matching, API error mapping, and static asset serving to focused modules under `src/api/`. The route matcher is only an allowlist predicate and does not replace authentication, tenant membership checks, or PostgreSQL RLS. Static serving retains realpath containment checks, traversal/symlink rejection, security headers, and HEAD semantics. Duplicate compliance route dispatch was removed. The server entrypoint is 17,441 characters at this revision, below the 40,000-character per-file ceiling used for this decomposition. New tests are included in the standard `node --test` suite. CI and CodeQL evidence is required on the final PR head before merge.


## Modularization continuation (2026-12-19)

The tenant API boundary extraction was extended across the partner persistence layer, browser client, OpenAPI contract, and PostgreSQL integration suite. Partner repository methods now compose from four domain modules while retaining the original `attachPartnerRepository` integration point. The public catalogue client and authenticated exchange workspace are separate ES modules. OpenAPI path operations are externalized into five bounded path groups and validated through the existing Swagger Parser contract check. PostgreSQL integration tests use a shared setup module and ordered suite imports to preserve a single database fixture lifecycle.

Historical migration `025_partner_scope_negotiation.sql` is intentionally unchanged: the migration runner verifies SHA-256 checksums for applied migration files and aborts if an applied migration is edited. Its size is therefore a migration-integrity exception, not a candidate for in-place splitting. The candidate lifecycle integration scenario remains a large focused test and is queued for further decomposition after test execution validates the shared fixture extraction.
