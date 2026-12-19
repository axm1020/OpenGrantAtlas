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
- [x] Unit, contract, HTTP process-level, and PostgreSQL 16 integration tests in CI.

## Next release gate — required before production tenant data

1. Deploy migrations to a dedicated staging PostgreSQL instance and validate the actual managed-service version, TLS configuration, connection limits, and migration permissions.
2. Configure a real OIDC issuer, audience, and JWKS endpoint; validate token rotation, expiry, issuer/audience rejection, and organization membership against staging identities.
3. Provision the first organization owner through the controlled administrative procedure and verify the runtime login has only the intended grants.
4. Configure managed backups, perform a restore into an isolated environment, and document recovery-point and recovery-time measurements.
5. Configure centralized logs, metrics, alerting, distributed rate limiting, and operational runbooks before production traffic.
6. Run an independent security review and load test against the deployed environment; do not infer production readiness from CI alone.
7. Expand matching beyond the current 5,000-record safety cap using versioned, database-side scoring before catalogue growth requires it.

## Unfunded Opportunity Exchange

- [x] Define evidence-governed demand-side need submissions, with private-by-default sharing and explicit scope.
- [x] Add deterministic, explainable candidate clustering across category, geography, capability overlap, and problem text.
- [x] Add verified-source-only funder signal alignment scoring; explicitly prohibit interpreting scores as award probability or proof of unannounced funding.
- [x] Add draft funding-program concept generation with participant-consent and non-funded status safeguards.
- [x] Add tenant-isolated PostgreSQL schema for needs, evidence references, organization capabilities, and draft program concepts.
- [x] Add authenticated, idempotent need submission and tenant-scoped listing APIs; submitted evidence cannot self-verify.
- [x] Add OIDC-allowlisted independent curator verification, immutable decisions, and an append-only review ledger for need evidence.
- [x] Capture immutable source snapshots and persist raw-content and visible-text hashes for extracted signal candidates.
- [x] Add owner/admin-only, purpose-bound, expiring public/consortium consent grants with idempotent append-only revocation events.
- [x] Add consent-bound consortium invitations, owner/admin recipient acceptance or decline, expiry, idempotency, and auditable revocation.
- [x] Enforce consent-aware public/consortium shared-need access, accepted invitation state, verified-evidence gating, and tenant RLS.
- [x] Add fixed-scope public-demand aggregation with a five-organization minimum cohort, per-organization median rollups, coarse beneficiary/urgency bands, and no exact counts or identifiers.
- [ ] Expand privacy-preserving network analytics with formal disclosure review, temporal differencing controls, and independently reviewed suppression thresholds.
- [ ] Expand aggregate analytics beyond fixed public category/geography buckets only after formal disclosure and temporal differencing review.
- [x] Add a versioned deterministic partner capability ranking kernel with verified-evidence, active-status, participant-exclusion, and conflict-disclosure gates.
- [x] Compose verified funder signals and evidenced delivery-partner capabilities into reviewable opportunity-formation candidates with stable IDs, provenance, and explicit no-contact/no-funding lifecycle states.
- [x] Add tenant-scoped partner profiles, opt-in verified discovery, and persisted conflict-of-interest declarations; expose them only through authenticated organization membership.
- [x] Persist candidate opportunity snapshots, provenance, lifecycle versions, and idempotent creation.
- [x] Require explicit approval from every originating organization before candidate partner outreach.
- [x] Complete candidate-bound partner invitations, scope negotiation, evidence-linked due diligence, bilateral acceptance, expiry, and withdrawal.
- [x] Persist deterministic funding-signal candidates against immutable source snapshots and require independent, field-specific curator verification before publication.
- [ ] Add human review UI for candidate clusters and draft program concepts. (Candidate formation and revision forms are now available; a dedicated review queue remains outstanding.)
- [x] Add curated Arabic, English, and Turkish category/capability alias normalization (`need-cluster-v2`); general translation and semantic equivalence remain out of scope.
- [ ] Evaluate clustering precision/recall on a reviewed multilingual benchmark before enabling automated recommendations.
- [ ] Validate market demand with funders, public agencies, universities, delivery organizations, and beneficiaries.
- [ ] Build an outcomes evidence graph linking needs, approved coalitions, delivery milestones, beneficiaries, and independently supported results.
- [x] Add an evidence-preserving IATI activity adapter that distinguishes publisher-reported commitments, disbursements, and expenditures without inferring grant availability or funded needs.
- [ ] Add scheduled IATI ingestion, immutable raw snapshots, revision tracking, FX evidence, and reviewable need-to-activity relationship candidates.
- [ ] Add funder interest and commitment lifecycle, keeping exploratory interest, signed commitment, award, and disbursement as distinct states.

- [x] Add an authenticated organization workspace UI for private needs, consent-authorized shared needs, opportunity candidates, verified partner discovery, funder engagements, commitments, and aggregate network insights.
- [x] Add a private-by-default need submission form with evidence metadata validation and idempotent API submission; evidence remains pending independent review.\n- [x] Add authenticated candidate formation from consent-authorized shared needs, optimistic revision forms, exact-revision originator approval, bilateral scope proposal negotiation, agreement approvals, and auditable capacity withdrawal controls.\n- [x] Add execution workspace UI for milestones, evidence references, outcome observations, evidence review, evaluator authorization, and independent verification.\n- [ ] Add secure evidence object storage, malware scanning, version lifecycle, scoped access, and revocation; current UI submits references and digests only.

## Funding intelligence

- [x] Source adapters, SSRF-resistant reachability monitoring, deterministic evidence-backed candidate extraction, and immutable source snapshots.
- [x] Human review queue with field-specific normalization, idempotent decisions, immutable review events, and current verified signal projections.
- [x] Changed, unreachable, or unsupported source content invalidates previously current verified signals until re-reviewed.
- [ ] Scheduled refresh orchestration with conditional requests, content fingerprints, and immutable snapshots.
- Curator operational summary for review workload, overdue items, source health, and verification freshness.
- Explicit verification expiry and stale-record transitions.
- Deadline and programme-change notifications.
- Source health, freshness, and extraction-quality dashboards.

## US and UK competitive intelligence

- [x] Grant Economics Engine: transparent award, match, project-cost, funding-gap, unallocated-headroom, and reimbursement-delay scenarios.
- [x] Initial Compliance Burden Engine: versioned US federal recipient obligations and UK GovS 015 grant-maker/general-grants checklist, with source references, applicability gates, evidence requirements, owner, due date, and optional effort-cost estimates.
- [ ] Expand US agency-specific deviations and award-term ingestion; maintain effective dates and regulatory change history.
- [ ] Expand UK local guidance, grant agreement clauses, and recipient-side obligation extraction without misattributing grant-maker duties to recipients.
- [x] Persist compliance workspaces and task ownership, due dates, effort/cost estimates, versioned status updates, tenant isolation, and audit events.
- [x] Provide tenant-scoped compliance operations metrics, upcoming deadline counts, overdue work queue, and task-status breakdown.
- [x] Link organization-owned project evidence to compliance tasks with tenant isolation, source hashes, review provenance, and owner/admin decisions.
- [ ] Add secure object-storage uploads, evidence version lifecycle, scheduled reminders, and configurable multi-stage approval workflow.
- [ ] Validate rulesets with grant administrators, auditors, and recipient organisations before production compliance use.

## Enterprise capabilities

- Organization onboarding and owner/member administration.
- Fine-grained roles, audit export, retention controls, and data export/deletion workflows.
- Distributed rate limiting, centralized logs, traces, and service-level metrics.
- Multi-region backup strategy, restore testing, and operational runbooks.
- Public API keys, quotas, usage metering, billing, and subscription entitlements.

## Release principle

Do not market a roadmap item as shipped until code, automated tests, operational configuration, and deployment evidence all exist.


- Curator evidence inspection endpoint for retrieving the exact immutable source snapshot associated with a review event.


## Partner network and trust governance

- [x] Persist tenant-owned partner profiles with bounded capability, sector, geography, and evidence metadata.
- [x] Default profiles to private visibility; require explicit owner/admin opt-in for network discovery.
- [x] Restrict discovery to verified, discoverable profiles and reset verification after material profile/evidence changes.
- [x] Expose authenticated profile read/update and bounded partner discovery APIs with OpenAPI contract.
- [x] Persist tenant-private append-only conflict-of-interest disclosures with idempotency, audit events, and least-privilege database grants.
- [x] Implement allowlisted curator verification/rejection/revocation with stale-snapshot protection, idempotency, reviewer notes, and immutable evidence snapshots.
- [x] Add candidate- and revision-bound partner invitations with immutable scope/due-diligence snapshots, verified partner profile binding, explicit partner conflict attestation, partner acceptance, owner confirmation, decline, withdrawal, expiry enforcement, idempotency, audit events, and tenant isolation.
- [ ] Add structured negotiation rounds, counter-proposals, due-diligence evidence exchange, and explicit amendment/re-approval of invitation scope.
- [x] Add tenant-private, append-only capacity declarations with bounded windows, explicit network-sharing intent, idempotency, and withdrawal history.
- [ ] Expose capacity to other organizations only through a separately consented, verified, privacy-reviewed discovery projection.
- [ ] Add conflict-aware partner recommendations and explicit capacity reservation/consumption after bilateral engagement acceptance.
- [x] Add a separate tenant-isolated append-only capacity reservation ledger with idempotent requests, provider approval, requester confirmation, decline, release, expiry and consumption events.
- [x] Serialize overlapping reservations per declaration and reject aggregate active/committed quantities above the declared capacity.
- [x] Restrict cross-tenant reservation requests to verified, discoverable, explicitly shared capacity declarations.
- [ ] Validate the reservation migration and concurrent overbooking behavior on staging PostgreSQL; add an operational expiry worker and validate the bilateral reservation workspace in staging.
