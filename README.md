# OpenGrantAtlas — The Unfunded Opportunity Exchange

An evidence-governed exchange for unmet needs, funders, delivery partners, and new coalitions.

OpenGrantAtlas discovers underfunded problems before they become conventional projects, then helps organizations form reviewable opportunity candidates around verified funding signals and evidenced delivery capabilities. It connects needs, funders, implementers, researchers, and partners through explicit consent and accountable human review. It is not a grant-writing assistant or an automated eligibility predictor.

## Current platform baseline

- Opportunity catalogue with official HTTPS source links and explicit verification status.
- Explainable matching across themes, applicant type, open-source commitment, and documentary readiness.
- Strict input validation and HTTPS-only evidence references.
- Server-owned opportunity data; client payloads cannot assert verified geography.
- JSON-backed atomic persistence for the curated catalogue, with PostgreSQL as the catalogue and tenant data source when configured.
- HTTP API with request IDs, bounded request bodies, IP rate limiting, secure response headers, and path traversal protections. Forwarded client IPs are honored only when the direct peer is explicitly allowlisted via `TRUSTED_PROXY_IPS`.
- Automated tests for validation, anti-spoofing, filtering/pagination, PostgreSQL tenant isolation, and serialized JSON-store writes.
- PostgreSQL catalogue import with immutable source snapshots and a guarded official-source reachability monitor.
- A human source-review queue for changed, unsupported, blocked, and unreachable sources, with append-only review history and separate factual-verification state.
- OIDC-protected curator API backed by a dedicated least-privilege PostgreSQL role; curator decisions cannot edit grant facts or mark them verified.

## Organization exchange workspace

The public interface includes an authenticated organization workspace for listing private needs, consent-authorized shared needs, opportunity candidates, verified discoverable partners, funder engagements, commitments, and privacy-preserving network insights. Organizations can submit new private needs with evidence references. The workspace calls the existing OIDC-protected tenant APIs; it does not bypass organization membership, consent, evidence review, or PostgreSQL row-level security. Access tokens are held in page memory only and cleared when the workspace is disconnected or the page is reloaded.

## Requirements

Node.js 20 or newer. Install dependencies before running the service.

```bash
npm install
npm test
npm run check
npm start
```

Open http://localhost:4173.

## API

- `GET /api/health` — service liveness.
- `GET /api/ready` — readiness, including PostgreSQL runtime-role safety checks.
- `GET /api/opportunities` — list opportunities with bounded `q`, `status`, `verification`, `sourceHealth`, and `applicantType` filters plus inclusive `deadlineFrom` / `deadlineTo` date filters, `sort` (`deadline_asc`, `deadline_desc`, `updated_desc`, or `name_asc`), `limit` (1–100), and `offset` pagination. The public catalogue provides paged navigation rather than loading the full catalogue into the browser.
- `GET /api/opportunities/:id` — retrieve one opportunity.
- `POST /api/match` — calculate explainable project fit.
- `GET /api/needs` and `POST /api/needs` — authenticated, tenant-scoped unfunded-need intake with idempotent submissions and pending evidence provenance. Cross-tenant access is limited to active public consent or accepted consortium invitations, verified evidence, and privacy-preserving aggregate release.
- `GET /api/needs/:id/sharing-consents`, `POST /api/needs/:id/sharing-consents`, and `POST /api/needs/:id/sharing-consents/:scope/revoke` — owner/admin-only, expiring, idempotent sharing grants and append-only revocations. Need intake remains private by default; consent explicitly authorizes each supported discovery scope.
- `GET|POST /api/needs/:id/consortium-invitations`, `GET /api/consortium-invitations`, `POST /api/consortium-invitations/:id/accept|decline`, and `POST /api/needs/:id/consortium-invitations/:invitationId/revoke` — consent-bound invitations to named organizations, owner/admin acceptance, expiry, idempotency, and auditable revocation. Accepted invitations enable read access only while the matching consent is active and at least one evidence reference is independently verified.
- `GET /api/shared-needs` — returns needs shared with authenticated organizations (public scope is not anonymous internet access) or consortium needs accepted by the authenticated organization, only while consent and invitation are active and at least one evidence reference is independently verified. Only verified evidence is returned.
- `GET /api/network/insights` — aggregates only active public-consent needs with verified evidence. Each category/geography bucket requires at least five distinct source organizations; results expose coarse bands, not exact counts or organization/need identifiers.
- `GET /api/signal-review-queue` and `POST /api/signal-candidates/:id/review` — persist deterministic funding-signal candidates from immutable official source snapshots and require independent curator verification before publication.
- `GET /api/signal-candidates/:id/history` — curator-only, paginated append-only review decisions with the original candidate evidence, extraction version, source-text hash, source URL, and immutable snapshot provenance.
- `GET /api/opportunities/:id/signals` — exposes only current verified funding signals with source URL, content hash, and capture time. A source change or failed source check invalidates the previous current signal until re-reviewed.
- `GET /api/need-evidence/review-queue` and `PATCH /api/need-evidence/:id/review` — OIDC-allowlisted independent curator review with immutable, idempotent decisions.
- GET/POST /api/funder-engagements — record and list non-binding funder interest against a specific, currently approved candidate revision; engagement events preserve due-diligence requests, submissions, indicative terms, withdrawal, and closure.
- GET/POST /api/funding-commitments and POST /api/funding-commitments/:id/accept|confirm-agreement|cancel — distinguish proposed amounts from accepted commitments; a commitment is treated as executed only after both parties confirm the same HTTPS agreement evidence hash.
- GET/POST /api/funding-commitments/:id/disbursements and POST /api/funding-disbursements/:id/paid|reverse|cancel — schedule installments within the executed commitment balance and record transfer evidence, reversals, or cancellations. These endpoints record financial evidence only and do not initiate payments.
- `GET /api/projects` and `POST /api/projects` — tenant-scoped project management when PostgreSQL and OIDC are configured.
- `GET /api/projects/:id`, `POST /api/projects/:id/evidence`, and `POST /api/projects/:id/matches` — tenant project, evidence, and persisted match history.
- `GET /api/audit` — organization-scoped append-only audit timeline (PostgreSQL/OIDC mode).
- `GET /api/audit/verify` — recompute and verify the tenant audit hash chain (up to 10,000 events per request).
- `GET /api/source-reviews` — list pending source-review items for allowlisted OIDC curators.
- `GET /api/source-reviews/:id/history` — read paginated, append-only curator decisions with immutable source snapshot provenance.
- `GET /api/source-reviews/:id/snapshots/:snapshotId` — inspect the exact immutable source snapshot linked to a review, restricted to that opportunity.
- Curator decisions must include `expectedSnapshotId` from the queue item; stale evidence returns HTTP 409 and requires reloading the queue before deciding. Decision POSTs also require a UUID `Idempotency-Key` header so safe client retries replay the original outcome without duplicate audit events.
- `GET /api/source-reviews/summary` — curator-only operational totals for pending reviews, overdue work, source health, verification freshness, and review reasons.
- Curator queue filters: `reason`, `sourceHealth`, `verification`, and `q` (2–120 characters); the response count uses the same filters as the result page.
- `POST /api/source-reviews/:id/decision` — record a `reviewed`, `dismissed`, or `reopened` decision with notes and verified OIDC subject.

The matching endpoint accepts JSON with `themes`, `applicantType`, `openSource`, `licenseSpdx`, and HTTPS evidence references. Unknown fields are discarded. Geography is always a manual review blocker until a trusted, server-side source verification workflow is implemented.

Catalogue create/update/publish endpoints remain disabled. The curator API changes review workflow metadata only and never edits grant amounts, deadlines, eligibility, or source facts. PostgreSQL mode requires running migrations and importing the catalogue with a privileged administrative connection before setting `STORAGE_DRIVER=postgres`. Tenant project endpoints require `DATABASE_URL`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, and `OIDC_JWKS_URL`; they use a verified bearer token and `x-organization-id` membership checks. Curator endpoints additionally require `DATABASE_REVIEW_URL` for the dedicated `opengrant_reviewer` role and `SOURCE_REVIEWER_SUBJECTS` containing exact OIDC subject values.

## API contract

The versioned HTTP interface is described in [`openapi.yaml`](openapi.yaml) using OpenAPI 3.1. It covers public catalogue and matching routes, PostgreSQL/OIDC tenant routes, audit verification, and the OIDC allowlisted curator workflow. Keep this contract synchronized with `src/server.js`; configuration-dependent routes are documented as such and do not imply that external services are provisioned.

## Exchange lifecycle and release gates

See [docs/EXCHANGE_LIFECYCLE_RELEASE_GATES.md](docs/EXCHANGE_LIFECYCLE_RELEASE_GATES.md) for the versioned candidate, partner negotiation, due-diligence, funder, delivery, outcomes, security, and production release contracts. This document distinguishes implemented capabilities from unimplemented gates and does not imply production deployment.

## Implementation status

See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) for the code-backed distinction between implemented capabilities, outstanding product work, and production release gates.

## Architecture and roadmap

See [docs/DATABASE.md](docs/DATABASE.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/OPERATIONS.md](docs/OPERATIONS.md) for the production operations runbook, [ROADMAP.md](ROADMAP.md), [DATA_GOVERNANCE.md](DATA_GOVERNANCE.md), and [SECURITY.md](SECURITY.md).

## Data integrity

- Every opportunity must have an official HTTPS source.
- Deadlines and amounts must be rechecked against the programme's current official page.
- A match score is a prioritisation aid, not legal advice or a funding prediction.
- Do not infer eligibility from country alone.
- Do not fabricate evidence, endorsements, programme status, or outcomes.

## License

AGPL-3.0-or-later.

### Reverse proxy and rate-limit identity

By default, the service ignores `X-Forwarded-For` and keys its in-process rate limiter to the TCP peer address. If the service is behind a reverse proxy, set `TRUSTED_PROXY_IPS` to a comma-separated allowlist of the proxy's exact IP addresses (IPv4 or IPv6). The resolver walks the forwarded chain from the trusted socket peer toward the client and selects the nearest untrusted hop; it ignores forwarding headers from untrusted peers and rejects malformed or oversized chains. Do not list client-controlled networks as trusted proxies. The rate limiter remains process-local; multi-instance deployments should enforce a shared edge/API-gateway rate limit as well.


### Coalition agreement and execution workspace

A mutually accepted scope is now converted into a separate agreement record. The originating organization and invited delivery partner must each record an explicit approval against that immutable accepted proposal before an execution workspace can be created. The workspace snapshots the agreed scope and candidate revision. Coalition parties can then define numbered milestones with an assigned responsible organization, target date, and acceptance criteria; record start, block, submit, accept, reject, reopen, or cancel events; submit content-hashed HTTPS evidence; and report outcome metrics only against evidence accepted by the other party. Agreement, workspace, milestone, evidence, and outcome records are append-only. This does not represent a legal signature, grant commitment, payment, or proof of causal impact.

### Funder engagement and financial evidence ledger

Funder interest is recorded separately from indicative terms, a proposed commitment, an accepted proposal, and an executed agreement. A funding commitment becomes executed only after the recipient accepts the proposal and both parties confirm the same agreement document hash. Installments can then be scheduled within the committed amount and marked paid only with a transfer reference and immutable HTTPS evidence hash. All records are append-only, tenant-isolated, idempotent, and audited. The system records evidence; it does not execute bank transfers, create a legal signature, or independently verify the truth of uploaded financial documents.

### Bilateral partner scope negotiation

After a candidate-bound partner invitation is accepted and confirmed by the candidate owner, either party may submit a bounded, reasoned scope proposal. Proposals are numbered, immutable snapshots. The other party may counter, accept, or decline; only the original proposer may withdraw. New proposal versions can only follow the counter-event from the other party, enforcing alternating negotiation. Every event is append-only, idempotent, tenant-scoped, and audited. Proposal creation revalidates the candidate revision, unanimous originator approvals, source access, invitation expiry/confirmation, and partner verification. Accepting a scope proposal does not itself execute a contract, create a project, or create a funding commitment.

### Candidate revision and supersession

The PostgreSQL tenant API exposes `POST /api/opportunity-candidates/:id/revisions`. A revision is created against an expected version, stored as an immutable snapshot with a server-generated SHA-256 fingerprint, and committed atomically with candidate version advancement. The operation is idempotent and rejects stale concurrent edits. Every new revision returns the candidate to `awaiting_consent`, so all originating organizations must approve the exact new snapshot again before partner outreach. This first revision endpoint intentionally keeps the source-need set and originating-organization set fixed; changing who is represented requires a separately governed source-set amendment. No partner invitation or external message is sent by revision creation.

### Delivery partner capability ranking

The `rankDeliveryPartners` domain function ranks a bounded set of tenant-authorized partner profiles against a candidate need cluster using declared capability, sector, geography, and independently verified evidence. It excludes inactive partners, participating organizations, undisclosed conflicts, and profiles without verified evidence. The versioned score is a discovery aid only: it does not establish legal eligibility, procurement suitability, capacity, availability, endorsement, or participant consent. The function is a domain kernel; tenant-owned partner profiles, opt-in discovery APIs, and tenant-private conflict disclosure APIs are now persisted behind PostgreSQL RLS. Consortium invitations remain governed by separate explicit consent and acceptance.

### Opportunity formation engine

The `buildOpportunityFormationCandidates` domain function composes independently verified funder signals with evidence-ranked delivery partners for a multi-organization candidate need cluster. It returns stable candidate identifiers, separate funder/partner score components, explicit lifecycle states (`candidate_for_human_review`, `not_funded`, no external engagement), source provenance, and mandatory due-diligence gates. It refuses missing or duplicate funding-signal identifiers and never invents a combined readiness score when partner evidence is absent. The output is a review queue candidate, not a funding offer, eligibility result, partner endorsement, or consent.


### Tenant partner registry and conflict governance

The PostgreSQL tenant API exposes `GET/PUT /api/partner-profile`, `GET /api/partners/discoverable`, and `GET/POST /api/partner-conflicts`. Profiles are private by default; owners/admins explicitly opt into discoverability. Network discovery returns only profiles whose visibility is discoverable and whose verification state is verified. Any material profile/evidence change resets verification to pending review. The runtime database role cannot set verification status directly.

Conflict disclosures are append-only, idempotent, audit-linked, and tenant-private to owners/admins. They record relationship type, description, disposition, counterparty, and optional validity end date. They are governance declarations, not automated legal determinations. Partner availability, endorsement, or consent to an engagement is never inferred.


### Independent partner verification

Partner evidence verification uses the existing curator boundary: an exact OIDC subject in `SOURCE_REVIEWER_SUBJECTS` and a dedicated `DATABASE_REVIEW_URL` connection. `GET /api/partner-review-queue` returns pending profiles with a deterministic profile fingerprint. Curators submit `verified`, `rejected`, or `revoked` decisions to `POST /api/partner-profiles/{organizationId}/review`, including the fingerprint they inspected and an idempotency key. A stale profile snapshot is rejected; each accepted decision stores an immutable profile/evidence snapshot and reviewer note. Verification requires at least one HTTPS evidence reference with a SHA-256 content hash.


### Partner capacity governance

Organizations can maintain tenant-private, time-bounded delivery capacity declarations through `/api/partner-capacity`. Each record includes a capability, sector, geography, quantity/unit, and availability window; owners/admins can withdraw it with an auditable reason. Declarations are append-only and idempotent. Explicit network-sharing intent is recorded but is not published or treated as a reservation. Cross-tenant capacity discovery and engagement acceptance remain gated on separate consent and verification work.


## Product strategy

See [docs/PRODUCT_STRATEGY.md](docs/PRODUCT_STRATEGY.md) for the market boundary, differentiators, remaining release gaps, and the product thesis behind The Unfunded Opportunity Exchange.


### Development-finance interoperability

The IATI activity adapter is documented in [docs/IATI_INTEROPERABILITY.md](docs/IATI_INTEROPERABILITY.md). It preserves publisher-reported activity and transaction facts, distinguishes commitments from disbursements and expenditures, and explicitly prevents treating an activity as an open grant or proof that a need is funded. Scheduled ingestion and persistent funding-flow analytics remain future integration gates.

## Opportunity candidate governance

Verified needs can now be combined into a persistent opportunity candidate. Each candidate stores an immutable revision and the organizations that originated its source needs. Every originator must approve the exact revision through an owner/admin decision before the candidate is marked ready for partner outreach. Approval and revocation are auditable, idempotent, and tenant-scoped. Current source consent and verified evidence are rechecked continuously when readiness is read; revoked or expired consent blocks readiness. This does not yet send partner invitations or contact external organizations.

## Candidate-bound partner engagement

After every originating organization approves the same candidate revision, the candidate owner can invite a verified, discoverable delivery partner. The invitation freezes its scope and due-diligence snapshot, binds the candidate and partner profile revisions, and has an expiry. The invited partner must accept or decline with an explicit conflict declaration; the candidate owner must then confirm acceptance. Source consent, verified evidence, candidate approvals, and partner verification are rechecked at acceptance. Invitations are tenant-scoped and append-only. This records bilateral acceptance; it does not send external messages, reserve capacity, or claim delivery has started.


## Scheduled IATI funding-flow ingestion

OpenGrantAtlas includes a quota-aware IATI Datastore v3 connector, durable source registry, leased scheduler, immutable activity snapshots, and separate commitment/disbursement/expenditure transaction facts. The worker uses the structured IATI JSON response, preserves publisher provenance, deduplicates unchanged records by SHA-256, and shares API-key rate and daily quota controls across all configured sources.

The connector is implemented but requires deployment configuration before it is live. See [IATI ingestion operations](docs/IATI_INGESTION_OPERATIONS.md) and [IATI interoperability](docs/IATI_INTEROPERABILITY.md). The API key and separate worker/admin database URLs must be supplied through a secret manager; no credentials are committed.

## Independent outcome verification foundation

Execution outcomes remain reported measurements unless a separate independent verification record exists. The verification schema requires both execution parties to authorize the same evaluator appointment snapshot; the evaluator must be a different organization from both parties, disclose conflicts, and bind its decision to the accepted evidence content hash. Evaluator access to workspace, evidence, and outcome records is limited to the active dual-party appointment. Authorization and verification records are append-only. Decisions distinguish verified, not verified, and inconclusive, and require methodology, findings, and limitations. The tenant API exposes `POST /api/coalition-execution-workspaces/{workspaceId}/evaluator-authorizations`, `GET/POST /api/coalition-execution-workspaces/{workspaceId}/independent-verifications`, and the matching OpenAPI contract. Both parties must authorize the same deterministic appointment snapshot; the appointed evaluator records a decision bound to the accepted evidence hash. This does not imply causal impact attribution or beneficiary-level validation.
