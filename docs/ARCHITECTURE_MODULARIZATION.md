# Modularization Plan

## Objective

Reduce the maintenance cost of the API and PostgreSQL persistence layers without changing public API contracts, authorization behavior, database semantics, audit history, or runtime configuration.

## Non-negotiable compatibility rules

- Keep `src/server.js` as the current executable entry point until all routes have been extracted and verified.
- Preserve every HTTP method, path, status code, response envelope, validation rule, and idempotency requirement.
- Preserve tenant context setup, role checks, PostgreSQL row-level security behavior, transaction boundaries, lock ordering, and audit append semantics.
- Keep `src/postgres-store.js` as a compatibility facade while repository methods are extracted. Existing imports and tests must continue to work.
- Do not move SQL across transaction boundaries or split a multi-step transaction between repositories.
- No schema or migration changes are part of mechanical extraction commits.

## Target layout

```text
src/
  api/
    index.js                 # eventual bootstrap and middleware composition
    http.js                  # shared HTTP primitives
    middleware/              # request identity, rate limits, errors
    domains/
      catalogue/
      needs/
      partners/
      opportunities/
      funders/
      execution/
      compliance/
      audit/
  store/
    index.js                 # compatibility facade
    db.js                    # pool and transaction primitives
    shared/
      audit-chain.js
      tenant-context.js
    domains/
      catalogue/
      needs/
      partners/
      opportunities/
      funders/
      execution/
      compliance/
      audit/
  server.js                  # compatibility entry point during migration
```

## Incremental extraction sequence

1. Extract pure HTTP helpers and pure persistence utilities; add direct tests and keep old import paths compatible.
2. Extract read-only catalogue handlers and repositories first; compare response contracts and query behavior.
3. Extract need and partner domains while preserving tenant-scoped transaction wrappers and idempotency.
4. Extract candidate formation, funder lifecycle, coalition execution, compliance, and audit one domain at a time.
5. Convert `server.js` into a small bootstrap only after all route modules are independently tested.
6. Convert `postgres-store.js` into a facade only after every public method delegates to an extracted repository and compatibility tests pass.

## Current extraction slice

- `src/api/http.js` owns query integer parsing, JSON response writing, and bounded JSON request parsing.
- `src/store/shared/audit-chain.js` owns canonical JSON serialization and audit-chain verification.
- `src/server.js` imports the HTTP helpers from the new module.
- `src/api/domains/catalogue/handlers.js` owns read-only opportunity catalogue list/detail routes.
- `src/api/domains/matching/handlers.js` owns the project-to-opportunity matching endpoint.
- `src/api/domains/opportunities/handlers.js` owns the read-only opportunity signals route; PostgreSQL access remains delegated to the existing signal service.
- `src/api/domains/compliance/handlers.js` owns the pure compliance assessment endpoint; assessment logic and bounded JSON parsing are injected from the existing services.
- `src/api/domains/needs/handlers.js` owns need-evidence curator review queue and decision routes; storage availability, bearer authentication, reviewer authorization, pagination, idempotency validation, and decision services remain injected and execute in their original order.
- `src/api/domains/partners/handlers.js` owns partner-profile review queue, verification history, and review decisions. The enclosing source-review gate retains storage configuration checks, bearer authentication, and reviewer authorization before dispatch.
- `src/api/domains/partners/capacity-handlers.js` owns tenant-authenticated partner capacity listing, declaration, and withdrawal HTTP validation and dispatch. Tenant context and transactional persistence remain in the existing outer gate and PostgreSQL store.
- `src/api/domains/partners/profile-handlers.js` owns authenticated partner profile retrieval and profile/evidence submission validation. Organization scoping and persistence remain delegated to the existing PostgreSQL store.
- `src/api/domains/partners/network-handlers.js` owns verified/discoverable partner search and partner conflict disclosure HTTP routes. The authenticated tenant gate remains in the server bootstrap; persistence and transaction behavior remain in the PostgreSQL store.
- `src/api/domains/needs/network-read-handlers.js` owns authenticated shared-needs and public-network-insights read routes. Tenant identity and persistence remain in the existing outer gate and PostgreSQL store.
- `src/api/domains/needs/delivery-partner-handlers.js` owns tenant-authenticated delivery-partner matching for a need. Need visibility, organization isolation, and matching persistence remain in the existing PostgreSQL service.
- `src/api/domains/needs/consortium-invitation-handlers.js` owns tenant-authenticated invitation inbox, need-scoped invitation listing/creation, candidate response, and originator revocation routes. Consent checks, candidate binding, conflict disclosures, idempotency persistence, and append-only event semantics remain in the PostgreSQL store.
- `src/api/domains/needs/sharing-consent-handlers.js` owns tenant-authenticated need-sharing consent listing, grant validation, and consortium/public revocation HTTP routes. Consent authorization, audience enforcement, idempotency persistence, and audit semantics remain in the PostgreSQL store.
- `src/api/domains/opportunities/candidate-lifecycle-handlers.js` owns tenant-authenticated candidate listing/creation, source amendments and decisions, candidate revisions, and owner approval HTTP validation/dispatch. Candidate eligibility, snapshots, source governance, approvals and transactional audit behavior remain in the PostgreSQL store.
- `src/api/domains/reviews/read-handlers.js` owns read-only source-review and signal-review queue, summary, snapshot, and history routes. Reviewer authentication remains in the enclosing gate; query services remain injected.
- `src/api/domains/reviews/decision-handlers.js` owns source-review and signal-review decision HTTP validation and dispatch. Existing decision services retain their transaction, idempotency, concurrency, and audit responsibilities.
- Opportunity signal handler regression coverage includes storage-unavailable behavior, route fallthrough, response compatibility, and URL-encoded identifiers.
- `src/postgres-store.js` imports canonical serialization and re-exports `verifyAuditEvents` from its historical path.
- `src/store/domains/execution/repository.js` owns coalition execution workspace, milestone, evidence, outcome, evaluator-authorization, and independent-verification PostgreSQL methods. It receives the existing tenant, audit, canonicalization, and verification helpers through attachment; transaction boundaries and RLS context remain unchanged.
- No SQL queries, transaction scopes, schemas, or API contracts have been changed in these extraction slices.

## Exit gates for every extraction

- Node syntax checks on Node 22 and 24.
- Full unit and integration suite, including PostgreSQL integration tests.
- OpenAPI validation and API contract regression tests.
- CodeQL.
- Exact PR-head SHA verification before merge.
- No production deployment as part of refactoring.

- `src/api/domains/funders/engagement-handlers.js` owns tenant-authenticated funder engagement listing, creation, and due-diligence/terms lifecycle transitions. Candidate access, eligibility, state transitions, and audit persistence remain in the PostgreSQL store.
- `src/api/domains/partners/scope-agreement-handlers.js` owns partner scope proposal listing/creation/negotiation and scope-agreement creation, approvals, and revocation HTTP routes. Conflict checks, party authorization, immutable snapshots, transaction boundaries, and audit events remain in the PostgreSQL store.
- `src/api/domains/partners/invitation-handlers.js` owns candidate-bound partner invitation creation, tenant-scoped invitation listing, recipient responses, confirmation, and withdrawal HTTP routes. Candidate eligibility, partner verification, conflict gates, idempotency, and append-only invitation events remain in the PostgreSQL store.
- `src/api/domains/needs/submission-handlers.js` owns tenant-authenticated need listing and submission, including readiness enrichment and bounded validation. Need visibility, tenant isolation, idempotency persistence, and audit events remain in the PostgreSQL store.
- `src/api/domains/compliance/workflow-handlers.js` owns tenant-scoped compliance summary, assessment listing/creation/detail, task evidence linking/review, and task status HTTP validation. Compliance rules, task-state concurrency, evidence authorization, transaction boundaries, and audit persistence remain in the PostgreSQL store.
- `src/api/domains/projects/handlers.js` owns tenant-scoped project listing/creation/detail, evidence submission, and matching-run dispatch. Project validation, evidence uniqueness, match snapshots, and persistence remain in the existing validation and PostgreSQL services.
- `src/api/domains/funders/funding-lifecycle-handlers.js` owns tenant-authenticated funding commitment listing/creation/transitions and installment disbursement listing/creation/transitions. Funding conditions, balance/state invariants, transactional accounting, and append-only financial audit records remain in the PostgreSQL store.
- `src/api/domains/execution/handlers.js` owns tenant-authenticated coalition execution workspace, milestone, evidence, outcome, evaluator authorization, and independent verification HTTP routes. Execution state machines, evidence integrity, evaluator independence, verification records, transaction boundaries, and audit history remain in the PostgreSQL store.

- `src/store/domains/projects/repository.js` owns project CRUD and project-evidence persistence, attached to the existing `PostgresStore` compatibility facade. Tenant transactions, RLS context, evidence uniqueness, and append-only audit writes are preserved.

- `src/store/domains/funders/repository.js` owns funder engagement, funding commitment, and installment disbursement persistence. It reuses the shared append-only audit writer and canonical JSON implementation from the compatibility facade rather than maintaining a second audit-chain implementation. It remains attached to the `PostgresStore` facade, with tenant transactions, financial state transitions, idempotency, and audit writes preserved; `src/funder-lifecycle-store.js` remains a compatibility re-export.

- `src/store/domains/needs/repository.js` owns need submission, listing, and sharing-consent grant/revocation/read persistence. It is attached to the `PostgresStore` compatibility facade; tenant authorization, transaction boundaries, RLS context, evidence writes, idempotency, advisory locks, consent audience checks, and append-only audit writes are preserved.

- `src/store/domains/needs/repository.js` also owns consortium invitation creation, recipient response, originator revocation, source-side listing, and recipient inbox listing. The `PostgresStore` compatibility facade retains all five methods; tenant authorization, consent freshness checks, advisory locking, idempotency replay protection, invitation expiry, and append-only audit events remain within their original transaction scopes.

- `src/store/domains/partners/repository.js` owns partner profile retrieval/submission and discoverability, verification history, partner capacity declaration/withdrawal/listing, and conflict-disclosure creation/listing. Methods remain attached to the `PostgresStore` compatibility facade; tenant authorization, idempotency fingerprints, transactional audit events, and UUID validation remain in the original method flows.

- `src/store/domains/partners/repository.js` also owns partner invitation creation, recipient/owner transitions, invitation reads, scope proposal negotiation, and scope-agreement creation/approval/revocation. The `PostgresStore` compatibility facade retains all eleven methods; candidate approval snapshots, verified-partner checks, conflict gates, cross-tenant context restoration, advisory locks, idempotency replay protection, execution-workspace creation, transaction boundaries, and append-only audit events remain in their original flows.

- `src/store/domains/compliance/repository.js` owns compliance assessment creation/listing/retrieval, task updates, evidence linking/review, and organization-level compliance operations summaries. The `PostgresStore` facade retains all eight methods; organization scoping, role checks, optimistic task versions, idempotent assessment creation, transactional audit events, and evidence-review controls remain intact.


### Funding program concept persistence

Funding program concept persistence is isolated in `src/store/domains/funding-programs/repository.js`. The repository owns candidate creation and revision snapshots, source-set amendments, originator approval decisions, and candidate listing. The `PostgresStore` facade retains the existing method contract while injecting UUID validation, canonical fingerprinting, transactional audit writing, and source-set amendment snapshot helpers. Tenant authorization, idempotency, advisory locking, version checks, and database decision functions remain within the existing transaction boundaries.


### Network discovery and matching persistence

Shared-need discovery, delivery-partner matching, privacy-preserving public network insights, and match-run persistence are isolated in `src/store/domains/network/repository.js`. The `PostgresStore` facade retains the established method signatures. Tenant context remains enforced by the inherited `withTenant` transaction boundary; need-readiness assessment and partner ranking are injected from their domain services. Match-run audit events remain in the same write transaction as persistence.

### Need-intelligence domain decomposition

The former `src/need-intelligence.js` implementation is retained as a backward-compatible export facade. Its existing algorithms and validation behavior are organized by responsibility under `src/need-intelligence/`: shared normalization and evidence primitives, need submission validation, need clustering, documentary readiness, funder-signal alignment, funding-program concept drafting, delivery-partner capability ranking, and opportunity-formation composition. The extraction preserves the original public exports and keeps scoring, evidence requirements, thresholds, disclaimers, and deterministic candidate identifiers in their original implementations. No persistence, API, authorization, or database behavior is changed by this source-only decomposition.

### Need persistence decomposition

The need-domain persistence composition point remains `src/store/domains/needs/repository.js`. It attaches three responsibility-focused repositories: need submission and listing, sharing-consent grant/revocation/read operations, and consortium invitation lifecycle operations. Each module attaches its existing methods to the same `PostgresStore` prototype, preserving all historical method names and the existing `withTenant` transaction boundary. SQL statements, advisory locks, idempotency fingerprints, consent checks, cross-tenant context handling, and append-only audit writes remain in their original method bodies. A focused attachment test verifies that the composition facade exposes the complete method set.
