# Exchange Lifecycle and Production Release Gates

**Status:** implementation contract and release-control document  
**Baseline:** `main` at `18ae51b49c5adce782970b73fb4f4d7414f67d57`  
**Scope:** the remaining lifecycle between an approved opportunity candidate and independently evidenced outcomes.

This document is an engineering contract, not a claim that the workflows below are implemented or that production is deployed. Every gate must be backed by code, database constraints, API contract, automated tests, and an operational exercise before it is marked complete.

## 1. Product lifecycle

The exchange must model distinct, auditable states. A state in one lane must never imply a state in another.

| Lane | Required states | Must not imply |
| --- | --- | --- |
| Need | private draft → submitted → evidence reviewed → consented for a named scope → shared while consent remains active | project approval, funding, or public disclosure |
| Candidate | assembled → originator approval pending → approved for partner engagement → superseded or withdrawn | a project, award, or external contact |
| Partner engagement | invited → partner response → owner confirmation → active engagement → amended, completed, declined, expired, or withdrawn | reserved capacity, procurement approval, or delivery performance |
| Funder participation | discovered signal → reviewed signal → interest expressed → diligence → indicative terms → formal commitment → agreement → disbursement | award based on a match score or inferred commitment |
| Delivery | proposed plan → agreed milestones → in progress → blocked or changed → completed or terminated | verified outcomes without evidence |
| Outcomes | reported output → evidence reviewed → outcome observation → evaluation → impact report | causal attribution unless an explicit evaluation supports it |

## 2. Candidate revision and supersession contract

The current candidate workspace stores an immutable initial revision and binds originator approvals to its version and SHA-256. The next revision capability must preserve that model.

### Required write operation

A revision request must include:
- candidate ID and expected current version;
- a UUID idempotency key;
- a complete replacement title and structured concept;
- the exact source-need ID set, unless a separately authorized source-set amendment is used;
- a concise material-change rationale.

The server must:
1. Lock the candidate row and its lifecycle key inside one transaction.
2. Verify the caller is an owner/admin/editor of the candidate-owning tenant.
3. Reject stale expected versions with HTTP 409 and return the current version identifier.
4. Revalidate every source need, evidence review, active sharing consent, and accepted consortium invitation.
5. Recompute canonical JSON and SHA-256 server-side; never trust a client hash.
6. Append a new immutable revision. Never update or delete an earlier revision.
7. Move the candidate to `awaiting_consent`, making prior revision approvals ineligible for the new version.
8. Record a tenant audit event and idempotency fingerprint in the same transaction.
9. Return the new revision hash, version, approval summary, and readiness=false.

### Approval invariants

- An approval is valid only for one exact candidate ID, version, and snapshot hash.
- Any material change requires all originators to approve the new revision.
- A source-need set change must recompute the originator set and require explicit authorization from every newly represented originator; removed originators must remain in historical records.
- Revocation, expiry, loss of verified evidence, or invalidated consent must immediately make outreach readiness false.
- No notification or external contact is sent by revision creation or approval.
- Concurrent revision attempts must serialize; only one expected version may win.

## 3. Partner scope negotiation contract

Negotiation must be a separate append-only workflow, not mutable fields on the invitation.

### Negotiation round

Each proposal must bind:
- candidate ID, revision, and snapshot hash;
- invitation ID and partner profile revision;
- proposer organization and authenticated principal;
- structured scope: capabilities, deliverables, geography, beneficiary group, dependencies, exclusions, and proposed timeline;
- capacity declaration reference and its validity window, if supplied;
- due-diligence evidence references and their hashes;
- a rationale and expiry;
- an idempotency key and canonical request fingerprint.

Supported decisions:
- `accept`: accepts this exact proposal version;
- `counter`: appends a new proposal version and returns the negotiation to pending;
- `decline`: closes the negotiation without deleting prior proposals;
- `withdraw`: withdraws the proposer’s active proposal.

### Safety rules

- Only the recipient or proposing organization may act for its own side.
- A counter-proposal must not silently overwrite the prior scope.
- Material changes to candidate scope require candidate-owner review and, where the candidate itself changes, a new candidate revision and originator approvals.
- Recheck partner verification, active conflicts, capacity window, candidate approvals, source consent, and invitation expiry at acceptance.
- Capacity is a declaration, not a reservation. A reservation requires a separately designed bilateral commitment.
- The system must not infer endorsement, eligibility, procurement suitability, or funding.

## 4. Due-diligence evidence exchange

Implement evidence sharing as explicit references and access grants, not copied unrestricted documents.

Minimum evidence metadata:
- evidence ID, owning organization, classification, title, media type, byte size, SHA-256, source URI or managed-object reference;
- purpose, allowed recipient organizations, granted-by principal, created-at, expiry, and revocation state;
- review status and reviewer provenance, kept separate from the uploader’s claims.

Controls:
- private by default; least-privilege recipient access;
- purpose-bound, expiring grants and immediate revocation;
- malware/content scanning before managed-file availability;
- strict size/type allowlists and signed short-lived download URLs;
- no public bucket or permanent unauthenticated file URLs;
- audit grant, read, download, revoke, and review events without logging secret URLs;
- tenant isolation enforced by PostgreSQL RLS and object-storage authorization;
- retention/deletion policy must preserve legally required audit metadata without retaining unnecessary document contents.

## 5. Funder interest and capital lifecycle

Funder interest is not funding. Use a separate funder participation aggregate with append-only events.

Suggested stages:
1. `interest_registered` — funder explicitly asks to explore the candidate;
2. `diligence_requested` / `diligence_in_progress`;
3. `indicative_terms_shared` — non-binding terms, clearly labelled;
4. `commitment_approved` — formal commitment supported by documentary evidence and authorized signatories;
5. `agreement_executed`;
6. `disbursement_recorded`;
7. `expenditure_reported`;
8. `closed`, `withdrawn`, or `cancelled`.

Each event must preserve amount, ISO 4217 currency, effective date, conditions, source-document hash, actor, authority basis, and event time where applicable. Store monetary amounts as exact decimal/numeric values, never binary floating-point. Do not sum different currencies without a dated, sourced exchange-rate record and a declared conversion methodology. Commitment, disbursement, and expenditure must remain distinct.

## 6. Delivery and outcomes

A delivery engagement must have a separately accepted plan before it can enter active delivery.

Milestone records should include owner, due date, status, dependencies, acceptance criteria, budget reference, evidence references, and immutable change history. Completion requires a named reviewer and evidence. A changed timeline or deliverable must be recorded as a new version.

Outcome records must distinguish:
- activity and output;
- outcome observation;
- evaluation method and evaluator independence;
- evidence source and observation period;
- population/geography and disaggregation;
- limitations, uncertainty, and attribution statement.

Do not convert self-reported outcomes into independently verified impact. Public reporting must apply privacy thresholds, suppression, and anti-differencing controls.

## 7. Cross-cutting engineering requirements

### Data and concurrency
- PostgreSQL is the source of truth for tenant lifecycle state.
- Every mutating command is transactional and idempotent.
- Use row/advisory locks for aggregate transitions and optimistic expected-version checks for clients.
- Enforce critical invariants with database constraints/triggers where practical, not only route validation.
- Append-only event tables must deny runtime UPDATE/DELETE.
- Store exact canonical snapshots and hashes for every material decision.

### Security and privacy
- Keep runtime, curator, migration, and object-storage identities separate.
- Enforce tenant context transaction-locally and test RLS with the actual runtime role.
- Treat organization IDs, roles, reviewer identities, and evidence status from clients as untrusted.
- Apply purpose limitation, minimization, retention, export, and deletion controls.
- Threat-model cross-tenant IDOR, stale approvals, replay, race conditions, confused-deputy access, signed-URL leakage, and temporal inference.
- Log actor, tenant, request ID, action, resource, and decision provenance; never log tokens or secrets.

### API and compatibility
- Version all externally visible state transitions.
- Keep OpenAPI 3.1 schemas synchronized with runtime validation and error responses.
- Use stable machine-readable error codes for stale version, expired consent, revoked approval, conflict, capacity expiry, and idempotency-key reuse.
- Paginate every potentially unbounded list and cap request bodies.
- Do not silently change existing API semantics; add compatibility tests for prior clients.

### Observability
- Emit structured metrics for transition outcomes, conflict rates, queue age, source freshness, DB pool pressure, 4xx/5xx, and latency.
- Correlate requests with request IDs and tenant-safe trace attributes.
- Alert on repeated authorization failures, RLS violations, failed migrations, backup failures, and readiness regressions.
- Avoid tenant-sensitive labels in high-cardinality metrics.

## 8. Release gates and evidence

A gate is complete only when its evidence is linked to the exact release commit.

| Gate | Required evidence | Current status at baseline |
| --- | --- | --- |
| Candidate revision supersession | migration, store transaction, API, OpenAPI, concurrency/idempotency tests | Not implemented |
| Scope negotiation/counter-proposals | append-only proposal ledger, authorization tests, stale-state tests | Not implemented |
| Due-diligence evidence exchange | private storage, access grants, scan controls, RLS/object authorization tests | Not implemented |
| Funder lifecycle | event model, exact-decimal ledger, source evidence, authorization tests | Not implemented |
| Delivery milestones/outcomes | versioned plan, evidence review, audit history, privacy tests | Not implemented |
| Scheduled IATI ingestion | scheduler, immutable raw snapshots, retry/dead-letter handling, reconciliation tests | Not implemented |
| Production identity and database | real OIDC provider, runtime-role verification, staging smoke tests | Environment-dependent; not proven by repository CI |
| Security assurance | threat model, independent review, dependency and CodeQL results, remediation evidence | CodeQL is separate from a security audit |
| Performance | representative load test, query plans, pool limits, SLO report | Not established |
| Disaster recovery | encrypted backups, isolated restore, measured RPO/RTO, integrity checks | Not established |
| Commercial operations | tenant admin, export/retention, metering, billing, support/incident processes | Not implemented |

## 9. Safe delivery sequence

1. Candidate revision/supersession and originator re-approval.
2. Structured partner negotiation with immutable counter-proposals.
3. Due-diligence evidence exchange with private object access.
4. Funder interest and commitment lifecycle.
5. Delivery milestones and evidence-backed outcomes.
6. Scheduled source ingestion, reconciliation, and taxonomy governance.
7. Production staging, threat model, independent security review, load and restore exercises.
8. Commercial controls and customer operations.

Each stage must ship as a focused pull request with database migration tests, API contract tests, unit tests, PostgreSQL integration tests, and CI on the supported Node matrix. Merge only after the exact PR head is green and the migration is reviewed. Production deployment is a separate, explicitly verified operation.
