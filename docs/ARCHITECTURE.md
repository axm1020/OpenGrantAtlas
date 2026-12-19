# Architecture

## Runtime topology

OpenGrant Atlas has two supported storage modes:

- **JSON mode (default):** a curated opportunity catalogue is loaded from the seed file and maintained through serialized atomic JSON writes. This is suitable for local development and single-instance demonstrations, not concurrent multi-instance production writes.
- **PostgreSQL mode (opt-in):** the public opportunity catalogue, funders, source snapshots, tenant organizations, projects, evidence, match history, and audit events are stored in PostgreSQL. Public catalogue listing, detail, and matching use PostgreSQL when `STORAGE_DRIVER=postgres` is configured.

PostgreSQL tenant routes additionally require a configured OIDC issuer, audience, JWKS endpoint, and a database runtime role that does not own protected tables, run as superuser, or bypass row-level security. No production database, identity provider, or deployment is assumed to be connected merely because the code exists.

## Application modules

- `src/server.js`: HTTP routing, request IDs, body limits, bounded in-memory IP rate limiting, static asset serving, and optional tenant API.
- `src/client-ip.js`: fail-closed client IP resolution that ignores forwarded headers unless the direct socket peer is in the explicit `TRUSTED_PROXY_IPS` allowlist, and walks proxy chains from the trusted edge inward to resist spoofed leftmost values.
- `src/validation.js`: allowlist-based project validation, public HTTPS evidence validation, and safe normalization of official/application URLs.
- `src/matching.js`: deterministic, explainable project-fit score; legal and geographic eligibility are not inferred.
- `src/query.js`: bounded JSON-catalogue search, filters, pagination, and deterministic sorting.
- `src/store.js`: serialized atomic JSON persistence for the default catalogue.
- `src/postgres-store.js`: parameterized PostgreSQL access, transaction-local tenant context, role checks, evidence storage, match history, and hash-chained audit events.
- `src/oidc.js`: RS256 JWT verification against an HTTPS JWKS endpoint with exact issuer/audience checks.
- `src/migrate.js`: advisory-locked, checksummed, transactional schema migration runner.
- `src/import-catalogue.js`: privileged, transactional import of curated catalogue records and immutable source snapshots.
- `src/source-extraction.js`: bounded deterministic extraction of deadline, funding-amount, programme-status, and applicant-eligibility candidates from visible source text. Every candidate retains a supporting excerpt and is explicitly review-required; extraction never changes catalogue facts or factual-verification state.
- `src/verify-sources.js`: guarded official-source reachability checks with DNS/IP validation, pinned IPv4 requests, redirect restrictions, conditional HTTP validators, explicit transient-versus-policy failure classification, bounded responses, content hashes, immutable snapshots, and review-queue triggers.
- `src/review-queue.js`: transactional curator queue with reviewer identity, notes, immutable snapshot references, and append-only decision history.
- `src/source-review-auth.js`: fail-closed exact-subject allowlist for OIDC curator access.
- `src/source-review-history.js`: read-only, paginated append-only review history joined to immutable source snapshot provenance.
- `src/source-review-summary.js`: read-only curator operational aggregates for queue workload, source health, and verification freshness.
- `src/source-review-snapshot.js`: opportunity-scoped read-only access to the exact immutable source snapshot used during curator review.
- `public/`: responsive opportunity catalogue, filters, pagination, and project-fit interface.

## Curator source-review operations

The curator API is available only in PostgreSQL mode with the dedicated reviewer connection and an exact OIDC subject allowlist. Queue reads support bounded filters for review reason, source health, factual-verification state, and opportunity/source URL text. The filtered count and page use the same predicates. Review history is read-only and exposes append-only events with their linked source snapshot URL, content hash, and capture time. These endpoints do not change grant facts or promote factual verification. Decision submissions include the immutable snapshot ID observed by the curator. The server locks the opportunity row, re-reads the latest snapshot inside the transaction, and rejects stale decisions with HTTP 409 before writing an event or changing review state. This prevents a reviewer from approving or dismissing a source version that changed after the queue was loaded. Each API decision also carries a client-generated UUID `Idempotency-Key`, persisted under a partial unique index on the append-only review event. An identical retry by the same reviewer replays the original result; reusing the key for a different payload returns HTTP 409. This protects the audit trail from duplicate submissions caused by timeouts or network retries.

## Curator operations summary

`GET /api/source-reviews/summary` uses the dedicated reviewer connection to aggregate pending/reviewed/dismissed work, due reviews, source-health categories, factual-verification states, and pending counts by reason. It is OIDC allowlist protected and read-only; it does not change catalogue facts or verification state.

## Curator source evidence inspection

Curators can retrieve a stored source snapshot only through the authenticated reviewer API and only when the snapshot belongs to the requested opportunity. The response includes the immutable hash, source URL, capture time, extraction version, and stored extracted content. Snapshot content is returned as data, not rendered as trusted HTML; it remains untrusted source material.

## Persistent compliance workspaces

The authenticated compliance workspace API persists the versioned assessment, task evidence requirements, owner, due date, effort/cost estimate, and task state in PostgreSQL. `GET /api/compliance/summary` provides tenant-scoped active/overdue/upcoming/unassigned/attention metrics, a status breakdown, and a bounded list of overdue tasks. Assessments and tasks are organization-scoped with forced row-level security and membership-based policies. Workspace creation requires a UUID `Idempotency-Key`; an identical retry replays the original assessment, while reuse with a different payload returns HTTP 409. Task updates use optimistic version checks to reject stale writes and preserve omitted PATCH fields; status transitions append hash-chained tenant audit events in the same transaction. Marking a task not applicable requires owner/admin approval. The runtime role receives only select/insert/update access to these tables. The migration and runtime-role bootstrap must both be applied before the endpoints are available.

Compliance evidence references can be linked from an organization's existing project evidence records to individual tasks. Links retain the source content hash and are reviewed by an organization owner/admin; decisions are immutable after the first review and are audit-chained. This is a reference registry, not a file-upload service: the source document remains at its existing HTTPS reference. The current workflow does not yet provide managed object-storage uploads, evidence version lifecycle, scheduled reminders, or configurable multi-stage approvals. Task completion is a recorded user assertion and does not establish legal compliance.

## Tenant request flow

1. The client presents a bearer access token and selects an organization using `x-organization-id`.
2. The server verifies the token signature, issuer, audience, expiry, and subject using the configured OIDC JWKS.
3. The PostgreSQL adapter opens a transaction and sets principal and organization context transaction-locally.
4. The adapter verifies the principal's organization membership and required role.
5. PostgreSQL row-level security independently enforces tenant context and membership policies for protected rows.
6. The operation commits or rolls back before the connection returns to the pool.

The organization header is only a selector. It is never treated as proof of membership.

## Delivery partner capability ranking

The pure domain function `rankDeliveryPartners` accepts a candidate cluster and a bounded list of partner profiles supplied by a caller that has already enforced tenant authorization. It uses a versioned, deterministic 100-point score: declared capability alignment (40), sector alignment (25), geography alignment (25), and independently verified evidence strength (10). Inactive profiles, organizations already participating in the cluster, profiles without an explicit no-conflict declaration, and profiles without verified HTTPS evidence are excluded with machine-readable reasons.

The ranking output preserves evidence URLs, content hashes, and source types, and explicitly requires human review of legal eligibility, procurement, capacity/availability, conflicts, and participant consent. It does not read the database, discover cross-tenant organizations, send invitations, or establish an endorsement. A tenant-scoped partner registry and invitation lifecycle remain separate release gates.

## Match provenance and decision integrity

The matcher returns criterion-level reasons and explicit review blockers. Persisted tenant match runs record:

- the algorithm version;
- a SHA-256 fingerprint of the project input;
- a SHA-256 fingerprint of the opportunity catalogue state used;
- the resulting match rows.

A match score is a prioritisation aid, not a legal eligibility decision or funding prediction. Geographic eligibility, programme status, and deadline validity require official-source review. A reachable HTTP source is not equivalent to factual verification.

## Audit integrity

Tenant project creation, evidence registration, and match execution append audit events in the same database transaction as the underlying mutation. Events are linked by a per-organization SHA-256 hash chain; database triggers enforce sequence continuity and reject update/delete operations. The audit verification endpoint reports whether the inspected range is valid and whether the full chain was checked. This is tamper-evident within the configured runtime trust boundary, not protection against a privileged database administrator.

## Trust boundaries

1. Browser input is untrusted; unknown project fields are discarded.
2. Browser-supplied verification and geography claims are never authoritative.
3. Geography and legal eligibility remain manual review items until a trusted verification process exists.
4. Official sources, application destinations, and project evidence are normalized through public HTTPS URL validation; unsafe optional application links are discarded.
5. Tenant access requires a verified identity and a database-verified organization membership.
6. The runtime database role must not own protected tables or bypass RLS.
7. Public opportunity write endpoints remain disabled; the curator source-review API does not grant catalogue editing or maintainer publishing privileges.

## Compliance engine scope and controls

The initial US recipient checklist is gated on an explicit federal-award confirmation and references 2 CFR Part 200 sections for financial management, internal controls, cost allowability, record retention, performance reporting, subrecipient monitoring, procurement, audit assessment, and closeout. Conditional subaward, procurement, and closeout facts remain unresolved until confirmed. Audit requirements are assessed against current thresholds and award-specific rules; the engine does not hard-code a universal audit threshold.

The UK checklist deliberately separates grant-maker responsibilities under GovS 015 from recipient obligations in the executed grant agreement. The detailed minimum-requirements guidance represented here is scoped to general grants; formula grants and grant-in-aid are routed to separate framework/local guidance rather than silently treated as covered. Task completion is self-reported evidence status, not proof of legal compliance. A not-applicable claim requires reviewer approval.

## Known architecture gaps and release gates

- The default JSON catalogue is not suitable for multi-instance concurrent writes; production deployments should use PostgreSQL.
- Staging deployment against the intended managed PostgreSQL service, real OIDC identity-provider validation, owner provisioning, backup/restore drills, and operational monitoring remain deployment gates.
- Semantic extraction and factual interpretation of changed programme content are not implemented. The new curator workflow records who reviewed a source snapshot and the workflow outcome, but a `reviewed` decision alone does not assert factual verification or update grant facts.
- The source-review API is a secured operational interface; a dedicated browser curator console and full identity-provider login UX remain future work. Deadline/programme-change notifications, compliance reminders and evidence attachment/version management, organization self-service administration, retention/export/deletion controls, billing, usage metering, and distributed rate limiting remain future work.
- CI and PostgreSQL integration tests do not replace an independent security review, production load test, or restore exercise.


## Reverse-proxy identity and rate limiting

The HTTP process does not implicitly trust `X-Forwarded-For`. `TRUSTED_PROXY_IPS` is an optional comma-separated list of exact IPv4/IPv6 proxy addresses. Forwarded chains are bounded to 20 hops and 2,048 characters, every hop must parse as an IP address, and resolution walks from the socket peer toward the client until the first untrusted hop. Malformed chains fall back to the socket peer. The existing in-memory limiter is per process; horizontally scaled production deployments must also apply shared rate limiting at the trusted edge or API gateway.


## API contract governance

`/openapi.yaml` is the OpenAPI 3.1 contract for the currently implemented HTTP routes. CI runs `npm run openapi:validate` through the standard `npm run check` command using Swagger Parser, rejecting invalid references and schema/contract structure before merge. It documents public catalogue/matching APIs separately from PostgreSQL/OIDC tenant and curator APIs, including the curator snapshot precondition and `Idempotency-Key` replay contract. Treat implementation behavior and integration tests as authoritative; update the contract in the same change whenever route paths, request headers, payloads, or response semantics change. The specification does not imply that PostgreSQL, OIDC, or production infrastructure is configured.


## Evidence-first source candidate extraction

The source monitor stores a normalized-text SHA-256 fingerprint and a bounded set of deterministic candidate signals alongside each immutable HTTP snapshot. The current extractor recognizes selected date, funding amount, programme status, and applicant-eligibility patterns. Each candidate includes a short source excerpt, extraction method, and an explicit human-review requirement.

This is triage assistance, not semantic understanding or factual verification. Candidates do not update opportunity amounts, deadlines, eligibility, programme status, or verification labels. Unsupported content is not parsed. The extractor is bounded to 1 MB of input and 20 candidates per snapshot; source snapshots remain untrusted data and must be inspected by an authorized curator.

## Evidence-backed opportunity formation

`buildOpportunityFormationCandidates` composes a multi-organization candidate cluster with current verified funder signals and the separately evidence-ranked delivery-partner list. It validates unique stable signal IDs, preserves funder source provenance and partner evidence references, and produces stable candidate IDs derived from the cluster members and funder signal. Funder alignment and partner capability are shown as separate components; the combined readiness score remains null when no qualifying partner evidence exists.

The lifecycle is deliberately non-committal: `candidate_for_human_review`, `not_funded`, `funderEngagement: not_contacted`, and `partnerEngagement: not_contacted`. Every candidate carries explicit legal, programme freshness, budget, partner due-diligence, and consent review gates. This pure domain function does not contact external parties, grant eligibility, imply funding availability, or substitute for the tenant-scoped partner registry and invitation workflow.


## Tenant-scoped partner registry and conflict governance

Migration 020 introduces one partner profile per tenant organization. Profiles contain bounded capability, sector, geography, and evidence metadata; visibility defaults to private. The base profile table remains tenant-private under forced RLS. Cross-tenant discovery uses a security-barrier view that exposes only a reduced public projection (public name, website, sectors, geographies, capabilities, verification state, and update time) for explicitly discoverable, verified profiles. The view is owned by a dedicated NOLOGIN, non-superuser, SELECT-only BYPASSRLS role; the application runtime role is not a member and cannot query private cross-tenant columns through the base table. Discovery queries use GIN indexes for sector, geography, and capability filters.

Only organization owners/admins can create or update profiles. The application always creates profiles in `pending_review`; material identity, capability, geography, sector, or evidence changes reset the state to `pending_review`. The runtime role has column-scoped insert/update privileges and cannot write the verification column. A separate privileged verification workflow is still required before real profiles can enter the discoverable set.

Conflict-of-interest declarations are immutable tenant-private events. Owner/admin access is checked in the application transaction and again in row-level security. Each event includes a globally unique idempotency key, canonical request fingerprint, actor subject, counterparty, conflict taxonomy, narrative, disposition, optional validity end, and request correlation ID. The runtime role can select/insert but cannot update/delete the ledger. The application appends a linked tenant audit event in the same transaction. These declarations support governance review; they do not make legal determinations or imply a conflict has been resolved merely because a disposition was entered.

Implemented endpoints are `GET/PUT /api/partner-profile`, `GET /api/partners/discoverable`, and `GET/POST /api/partner-conflicts`. They require a verified OIDC subject, tenant header, and owner/admin capability except partner discovery, which requires tenant membership. Discovery is opt-in and verification-gated. Consortium invitation/acceptance remains a separate, consent-bound lifecycle and is not automatically triggered by a match.

The migration and integration tests cover tenant isolation, opt-in discovery, verification gating, self-verification prevention, conflict idempotency, and immutable disclosure history. Candidate-bound partner invitations, capacity/availability declarations, explicit engagement acceptance, and production PostgreSQL/OIDC deployment validation remain release gates.


## Independent partner evidence verification

Partner profile verification uses the existing exact-subject OIDC curator allowlist and a separate `DATABASE_REVIEW_URL` pool. The reviewer queue returns only pending profiles and a deterministic SHA-256 fingerprint of the profile identity, taxonomy, visibility, and evidence metadata. A decision must include the fingerprint the reviewer inspected; the service locks the profile row and rejects a stale fingerprint before changing verification state. Decisions are idempotent and append an immutable event containing the reviewer subject, decision, note, request ID, profile fingerprint, and exact JSON evidence/profile snapshot.

The reviewer database role can read partner profiles and update only `verification_status` and `updated_at`; it cannot edit profile facts or evidence. Its event ledger is SELECT/INSERT only and protected by forced RLS and an immutable trigger. The tenant runtime role cannot set verification status. A material profile/evidence change automatically returns the profile to `pending_review`. A revoke decision changes the current profile state to `stale` while preserving the historical decision event.


## Partner capacity and availability boundaries

Partner capacity is declared as an append-only, tenant-private event with a capability, sector, geography, quantity/unit, and bounded time window. Owners/admins can withdraw a declaration only by appending a reasoned event. The database rejects invalid windows, cross-tenant actor context, mismatched withdrawal snapshots, and repeated withdrawal. Capacity is not inferred from partner profiles and does not imply a booking, reservation, or commitment. A `shareWithNetwork` flag records explicit intent only; it does not expose capacity externally. Cross-tenant capacity discovery and engagement acceptance remain separate release gates requiring consent-aware projection and explicit bilateral acceptance.

## Persisted opportunity candidates

`POST /api/opportunity-candidates` creates a tenant-owned candidate from 2–30 accessible, submitted needs with independently verified evidence. It stores an immutable first revision and records every source-owning organization. `GET /api/opportunity-candidates` returns revision provenance, per-originator approval coverage, and a computed outreach-readiness gate.

Each source-owning organization approves or revokes the exact revision through `POST /api/opportunity-candidates/{candidateId}/approvals`, authenticated in that organization's tenant context. Only owners/admins may decide. Decisions are append-only and idempotent. The approval hash binds the decision to the exact candidate snapshot; a changed revision will require a new version and new approvals. The current implementation persists revision 1; revision editing/supersession remains a separate roadmap item.

Readiness is computed from both unanimous active originator approvals and live source access. Revoked/expired consent or missing verified evidence blocks readiness. No partner invitation or outreach is emitted by this workflow.

## Candidate-bound partner engagement

- `POST /api/opportunity-candidates/{candidateId}/partner-invitations` creates a candidate-revision-bound invitation only after unanimous originator approval and live source-consent/evidence validation. The recipient must have a verified, discoverable partner profile.
- `GET /api/partner-invitations` returns the authenticated organization's sent or received invitations.
- `POST /api/partner-invitations/{invitationId}/respond` lets the invited partner accept or decline. Acceptance includes a conflict declaration; mitigated conflicts require a mitigation plan.
- `POST /api/partner-invitations/{invitationId}/confirm` records the candidate owner's second-side confirmation. `/withdraw` records an append-only withdrawal before confirmation.
- Invitations bind immutable scope, due diligence, candidate revision hash, and partner profile timestamp. Acceptance revalidates candidate approval, source evidence/consent, and partner verification to reject stale invitations.
- No email or external contact is sent; the invitation appears in the recipient organization's authenticated inbox. Scope negotiation and counter-proposals remain separate work.


## HTTP server boundaries

The HTTP entrypoint composes the application runtime and delegates three cross-cutting boundaries to focused modules:

- `src/api/tenant-route-matcher.js` owns the pure allowlist predicate for organization-scoped API paths. It does not authenticate callers or authorize organization membership; those checks remain in the server request pipeline and tenant-aware handlers.
- `src/api/error-response.js` maps known domain and database error codes to stable HTTP responses. It does not perform domain operations.
- `src/api/static-assets.js` serves files only from the resolved public root, rejects traversal and symlink escapes, preserves security headers, and supports GET/HEAD semantics.

Focused tests cover the route allowlist, stable error mapping, static asset headers, traversal rejection, symlink isolation, and HEAD responses. These modules are composed by `src/server.js`; tenant authentication, organization context selection, PostgreSQL RLS, rate limiting, health/readiness checks, and graceful shutdown remain in the application entrypoint.


## Modular repository, browser, and API contract boundaries

Partner persistence is composed from focused modules under `src/store/domains/partners/`: profile and capacity, invitation and conflict disclosure, scope negotiation and agreements, and capacity reservations. `repository.js` is the composition entrypoint; the extracted methods are attached to the same `PostgresStore` prototype so tenant transaction semantics and cross-domain method calls remain unchanged.

The browser entrypoint `public/app.js` owns public catalogue search and imports `public/exchange.js` for the authenticated tenant workspace and its lifecycle forms. The modules execute as ES modules and keep access tokens in page memory only.

The OpenAPI contract keeps metadata and reusable components in `openapi.yaml`; path operations are grouped into bounded external YAML fragments under `openapi/paths/`. `scripts/validate-openapi.js` resolves and validates the complete contract, including operation identifiers and protected-route security requirements.

PostgreSQL integration scenarios are registered by `tests/postgres.integration.test.js` and grouped under `tests/postgres.integration/`, sharing one fixture lifecycle so database roles, tenant setup, and teardown are not duplicated.
