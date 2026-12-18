# PostgreSQL data layer

## Runtime adapter

`src/postgres-store.js` provides a parameterized PostgreSQL adapter for the global opportunity catalogue and tenant-owned projects, evidence, immutable match runs, and hash-chained audit events.

Set `DATABASE_URL` and install dependencies before running migrations:

```bash
npm install
npm run db:migrate
```

The migration runner uses a PostgreSQL advisory lock, applies each migration and its checksum record in one transaction, records SHA-256 checksums, and refuses to silently accept edits to an already-applied migration.

## Catalogue import and runtime source of truth

After migrations, import the reviewed catalogue through a separate privileged connection:

```bash
DATABASE_ADMIN_URL='postgres://catalogue-admin:…@db-host/opengrant' \
  npm run db:import-catalogue -- data/opportunities.json
```

The importer validates HTTPS sources, bounds record sizes and grant amounts, maps unverified source labels without asserting eligibility, stores a SHA-256 source fingerprint, and retains immutable source snapshots. A changed source fingerprint marks the opportunity stale and clears its prior verification timestamp. Re-imports are serialized and transactional.

With `STORAGE_DRIVER=postgres`, public listing, detail, and matching routes read from PostgreSQL; JSON seed data is not silently treated as the production catalogue. PostgreSQL catalogue matching is deliberately bounded to 5,000 records until a versioned database-side scoring strategy is introduced.

Migration 011 adds a GIN index for applicant-type array containment and dedicated B-tree indexes for each supported stable catalogue sort (`deadline_asc`, `deadline_desc`, `updated_desc`, and `name_asc`). Existing theme and status/deadline indexes remain in place. These indexes improve the common filter/order paths without adding an extension dependency; substring search across names, summaries, funders, and notes remains a separate workload that should be measured before introducing trigram indexing.



Matching v2 returns a deterministic deadline signal (`expired`, `closing_soon`, `closing_later`, `no_deadline`, or `invalid_deadline`) alongside the project-fit score. The signal is intentionally excluded from the fit score: a deadline is a prioritisation cue, not proof that a programme is open or that an applicant is eligible. Persisted match snapshots fingerprint the deadline and source-verification state so changes to those inputs are distinguishable across runs.

## Official source reachability monitoring

The source monitor is a separate privileged maintenance job. The monitor uses stored ETag and Last-Modified validators for conditional requests. A valid HTTP 304 is recorded as a successful unchanged check and reuses the prior immutable content snapshot instead of writing an empty or duplicate snapshot. Validators are not forwarded across redirects, even when the redirect remains on the same host. Unsupported response formats expire factual verification rather than preserving a stale `verified` label. It checks at most 50 due HTTPS sources per run, pins DNS resolution to validated public IPv4 addresses, rejects private/reserved destinations, blocks cross-host redirects, enforces TLS certificate verification, limits response size and request time, and stores content hashes plus immutable response snapshots.

Failure classification keeps transient DNS, TLS, timeout, and connection failures as `unreachable`, while explicit URL-policy violations, non-public address resolutions, cross-host redirects, redirect-limit violations, and oversized responses are `blocked`. Both states expire prior factual verification and receive an earlier retry; neither is promoted to factual verification.

Reachability is not factual verification: a successful HTTP response never changes `verification_status` to `verified`, and the monitor never changes grant amounts, deadlines, eligibility, or programme status. A reachable source is scheduled for a seven-day recheck; failed or unsupported sources are reviewed sooner.

To enable the scheduled GitHub Actions workflow, configure the repository secret `DATABASE_MONITOR_URL` for the dedicated least-privilege monitor login and repository variable `ENABLE_SOURCE_MONITOR=true`. The monitor is intentionally disabled until those privileged credentials and an explicit activation flag are configured.

## Human source review governance

Migration 009 adds a separate source-review workflow to the global catalogue. A source change, unsupported response, or failed source check places the opportunity in the `pending` review queue with a machine-readable reason. The queue status is independent from `verification_status` and `source_health_status`: neither an HTTP success nor a curator workflow decision automatically proves grant facts, eligibility, or programme status.

Use a dedicated least-privilege review connection, never the application runtime login or migration administrator. Run `db/bootstrap/reviewer-role.sql` with a database administrator, then grant `opengrant_reviewer` to a dedicated login such as `opengrant_curator`:

```sql
GRANT opengrant_reviewer TO opengrant_curator;
```

Set `DATABASE_REVIEW_URL` to that login for the API and CLI. The role can read catalogue/source snapshots, update only review metadata, and append review events. It cannot change grant facts, eligibility, source URLs, tenant memberships, or financial/project data.

```bash
DATABASE_REVIEW_URL='postgres://opengrant_curator:…@db-host/opengrant' npm run db:review-queue -- list 50
DATABASE_REVIEW_URL='postgres://opengrant_curator:…@db-host/opengrant' npm run db:review-queue -- decide <opportunity-id> reviewed <reviewer-id> "Compared the official source snapshot and checked the recorded facts."
DATABASE_REVIEW_URL='postgres://opengrant_curator:…@db-host/opengrant' npm run db:review-queue -- decide <opportunity-id> dismissed <reviewer-id> "No actionable programme change was found."
DATABASE_REVIEW_URL='postgres://opengrant_curator:…@db-host/opengrant' npm run db:review-queue -- decide <opportunity-id> reopen <reviewer-id> "New evidence requires another review."
```

Completed decisions require a reviewer identity and non-empty notes. Each decision records the latest immutable source snapshot ID in `opportunity_review_events`; automatic queue entries are also recorded as system events, and event rows reject updates and deletes. Reopening returns the item to `pending`. These actions update workflow metadata only and deliberately do not set `verification_status` to `verified`.

### OIDC-protected curator API

The HTTP API requires PostgreSQL, OIDC, and `DATABASE_REVIEW_URL`. Configure `SOURCE_REVIEWER_SUBJECTS` as a comma-separated allowlist of exact OIDC `sub` claim values. The API derives the reviewer identity only from the verified bearer token; clients cannot choose or override the reviewer field. An empty allowlist disables the routes (503), and a valid non-allowlisted identity receives 403.

- `GET /api/source-reviews?limit=50&offset=0` returns the pending review queue.
- `GET /api/source-reviews/{opportunity-id}/history?limit=50&offset=0` returns the append-only event history, including reviewer, decision, reason, notes, event timestamp, and the immutable source snapshot URL, content hash, and capture timestamp when a snapshot is linked.

History access uses the same verified OIDC subject allowlist and dedicated least-privilege review connection. Pagination is bounded to 100 events per page; unknown opportunity identifiers return 404. The history endpoint is read-only and never mutates review or factual-verification state.
- `POST /api/source-reviews/{opportunity-id}/decision` accepts JSON `{ "decision": "reviewed" | "dismissed" | "reopened", "notes": "..." }`.

The API uses the dedicated review connection rather than the tenant runtime connection. Curator access is separately controlled by the explicit subject allowlist; it is not inferred from organization membership or client-supplied headers. Decisions are recorded with the verified subject and immutable snapshot reference; they remain workflow-only and do not mark catalogue facts verified.

## Tenant transaction boundary

Every tenant operation runs in one checked-out connection and one transaction. The adapter sets both identity values with transaction-local `set_config(..., true)`, checks the principal's membership and role, performs the operation, and commits or rolls back before releasing the connection. SQL statements are parameterized.

Database row policies independently verify both the organization context and a matching membership for the current principal. Read access is available to members; project and evidence writes require owner/admin/editor; project deletion is restricted to owner/admin. Match runs are append-only through the adapter's contract. Project creation, evidence registration, and match execution write an audit event in the same transaction. The tenant audit endpoint returns the newest events first with bounded pagination; the database sequence and hash chain preserve the append order. The database enforces tenant identity, per-organization sequence continuity, previous-hash linkage, and rejects event updates/deletes.

## Tenant API

When the server is started with `STORAGE_DRIVER=postgres`, it enables the tenant project routes and requires OIDC configuration:

- `OIDC_ISSUER` — exact HTTPS issuer expected in JWT claims.
- `OIDC_AUDIENCE` — API audience expected in JWT claims.
- `OIDC_JWKS_URL` — HTTPS JWKS endpoint used for RS256 signature verification.
- `DATABASE_URL` — PostgreSQL connection string.
- `x-organization-id` — selected organization UUID; this is only a selector, never proof of access.

The API verifies the bearer token's signature, issuer, audience, expiry, and subject. PostgreSQL then independently checks the subject's organization membership and role. Routes include project listing/creation, project retrieval, HTTPS evidence registration, and persisted matching runs, and a read-only audit timeline at `GET /api/audit`. Matching snapshots the project input fingerprint, catalogue fingerprint, and algorithm version.

## Controlled organization provisioning

After migrations and runtime-role setup, provision the first organization owner using a separate privileged connection:

```bash
DATABASE_ADMIN_URL='postgres://migration-admin:…@db-host/opengrant' \
  npm run db:provision-org -- \
  --name "Research Team" \
  --slug "research-team" \
  --owner-sub "exact-oidc-subject"
```

The owner subject must be copied from a verified identity-provider account. The command creates the organization and owner membership in one transaction, serializes duplicate slug attempts with a PostgreSQL advisory lock, and never exposes privileged provisioning through the public HTTP API. Keep `DATABASE_ADMIN_URL` separate from the application's runtime secret.

## Runtime database role bootstrap

Run `db/bootstrap/runtime-role.sql` once with a privileged database administrator after migrations. Then grant the non-login role to the dedicated application login:

```sql
GRANT opengrant_runtime TO opengrant_app;
```

Replace `opengrant_app` with the actual login role. That login must not own protected tables, must not be a superuser, and must not have `BYPASSRLS`. The runtime role is deliberately non-login and receives only the table privileges required by the adapter. Keep the migration owner and application login separate.

## Source-monitor database role

Run `db/bootstrap/maintenance-role.sql` once with a database administrator. Grant the resulting non-login `opengrant_maintenance` role to a dedicated login and use that login only for the scheduled source monitor. It can read the catalogue and snapshots, update only source-health and review fields, and append source snapshots; it cannot edit grant facts, memberships, projects, or audit history.

## Deployment requirements

- Use a dedicated runtime database role that is not a superuser, does not own protected tables, and has no `BYPASSRLS` attribute.
- Keep migration credentials separate from runtime credentials. The migration role may own schema objects; the runtime role must receive only required table and sequence privileges.
- Never set `app.principal_id` from an unverified request field. It must come from a verified identity-provider subject.
- Never treat an organization UUID as proof of membership.
- Provision the first organization owner through a controlled administrative/bootstrap workflow; membership administration is not exposed by the public API.
- Keep `DATABASE_URL` in the deployment secret manager. Do not commit credentials.
- Configure TLS verification, managed PostgreSQL backups, and tested restore procedures before production use.

## Current integration boundary

GitHub Actions provisions PostgreSQL 16 and executes the migration, catalogue, RLS, pooled-connection isolation, runtime-role, source-monitor, and audit-chain integration tests. This proves the tested database behavior in an ephemeral CI environment; it does not prove that a production database, identity provider, secrets, backups, or deployment have been configured. Production rollout still requires staging validation with the actual managed database and identity-provider configuration.


## Curator queue and review history API

The allowlisted curator API uses `DATABASE_REVIEW_URL` and the non-login `opengrant_reviewer` role. `GET /api/source-reviews` supports bounded `limit` / `offset` pagination and exact `reason`, `sourceHealth`, and `verification` filters, plus a 2–120 character search over opportunity names and source URLs. Unsupported filter values return HTTP 400. Page rows and total count share the same parameterized predicates.

`GET /api/source-reviews/:id/history` is read-only and paginated. It returns append-only review events and the linked immutable source snapshot identifier, URL, SHA-256 content hash, and capture timestamp. The reviewer role receives SELECT access only for the history tables; no grant facts or factual-verification fields are changed by queue filtering or history retrieval.


`GET /api/source-reviews/summary` performs read-only aggregate queries through `DATABASE_REVIEW_URL`. It returns overall review totals, due-review count, earliest pending review time, grouped pending reasons, source-health counts, and verification-state counts. It requires the same verified OIDC subject allowlist and reviewer role as the queue/history endpoints.


`GET /api/source-reviews/:id/snapshots/:snapshotId` retrieves a single immutable source snapshot only when its `opportunity_id` matches the requested opportunity. It returns snapshot provenance and stored extracted content through the read-only reviewer role. A missing or cross-opportunity snapshot returns the same 404 response, avoiding resource-existence disclosure. Snapshot contents remain untrusted data and must not be rendered as executable HTML.


Curator decision requests include `expectedSnapshotId`, the immutable source snapshot ID shown when the reviewer opened the queue item. While holding the opportunity row lock, the API compares that value with the latest stored snapshot. A mismatch returns HTTP 409 (`source_snapshot_changed`) and rolls back without inserting a review event or changing review state. Clients must reload the queue and inspect the new snapshot before submitting another decision. The CLI remains available for controlled administrative operations without this browser-staleness precondition.


Curator API decision requests must include a UUID `Idempotency-Key` header. The key is persisted as `opportunity_review_events.request_id` and protected by a partial unique index. An identical retry returns the original decision result without inserting a second event or repeating the state transition. A key reused with a different opportunity, reviewer, decision, notes, or evidence version returns HTTP 409 (`idempotency_key_reused`). Concurrent key collisions are normalized to the same conflict response. System-generated queue events and CLI invocations may leave the request key null or generate a one-shot UUID respectively.


## Partner trust records

Migration 020 adds a tenant-owned partner profile with explicit private-by-default visibility, bounded capability/sector/geography metadata, bounded evidence references, and a verification lifecycle. Discoverability is an explicit organization-admin choice; a discoverable profile is not a platform endorsement or proof of current availability.

Conflict-of-interest disclosures are stored as tenant-private append-only events. Only organization owners and administrators can read or append these records. The runtime role cannot update or delete disclosure history. Each event carries an idempotency key and a SHA-256 request fingerprint so the application service can safely enforce replay semantics.

This migration establishes the persistence and database authorization boundary only. Public partner discovery, profile mutation endpoints, disclosure workflows, and invitation integration must be implemented and tested in the application layer before these records are treated as an operational partner registry.


Partner discovery is exposed through a security-barrier view that returns only public organization name, website, sectors, geographies, capabilities, verification state, and update time. The base profile table remains tenant-private under forced RLS. The view is owned by a dedicated NOLOGIN, non-superuser, SELECT-only BYPASSRLS role; the application runtime role is not a member and cannot query private cross-tenant columns through the base table. The bootstrap temporarily grants schema CREATE only to transfer view ownership, then revokes it.


## Independent partner verification operations

The partner review queue and decision APIs reuse the exact OIDC subject allowlist in `SOURCE_REVIEWER_SUBJECTS` and the separate `DATABASE_REVIEW_URL` connection. Run `db/bootstrap/reviewer-role.sql` with the database administrator after migrations and runtime-role bootstrap, then grant `opengrant_reviewer` to the dedicated reviewer login (for example, `GRANT opengrant_reviewer TO opengrant_curator`). The reviewer login must not own protected tables and must not be a superuser or BYPASSRLS role.

Review decisions are bound to the profile fingerprint returned by the queue. A changed profile/evidence payload returns HTTP 409 and requires the curator to reload the queue. Verification decisions require at least one HTTPS evidence reference with a SHA-256 hash. Each decision stores an immutable JSON snapshot of the exact profile/evidence reviewed, the reviewer subject, note, decision, request ID, and idempotency fingerprint. The reviewer role can update only the verification state and timestamp; it cannot modify profile facts or evidence. Revocation moves the current profile to `stale` and appends a `revoked` event.


## Partner capacity declarations

Migration `021_partner_capacity_governance.sql` adds an append-only tenant-private capacity event ledger. Owners/admins may declare a capability, sector, ISO geography or GLOBAL scope, a positive quantity/unit, and an explicit UTC time window capped at 366 days. A declaration may record an explicit intent to share with the network, but this API does not publish capacity to other organizations or promise a reservation. Withdrawal appends a new event with a reason; it never edits or deletes the original declaration. Idempotency keys, actor context, tenant RLS, trigger-enforced lifecycle rules, and audit-chain events protect the lifecycle. Cross-tenant capacity discovery remains disabled until a separately consented, verified projection and privacy review are implemented.

## Opportunity candidate governance

Migration `022_candidate_originator_approvals.sql` adds immutable candidate revision snapshots, a source-originator registry, and an append-only approval/revocation ledger. Candidate creation accepts only submitted needs visible to the lead organization through existing tenant membership or active sharing consent, and requires independently verified source evidence. The revision records the source need IDs, originating organization IDs, normalized concept snapshot, version, and SHA-256 fingerprint.

Every originating organization must approve the exact revision hash through an owner/admin decision. The database function is owned by a dedicated NOLOGIN, narrowly granted BYPASSRLS governor role so it can validate cross-tenant originator membership and compute approval state without exposing raw approval rows across tenant boundaries. The runtime role cannot directly mutate approval events or candidate lifecycle state. Candidate state becomes `approved` only after all originators approve; a revocation returns it to `awaiting_consent`.

Readiness is stricter than approval count: every source need must remain submitted, retain verified evidence, and remain accessible to the candidate owner under current public/consortium consent and accepted invitation state. If consent expires or is revoked, `readyForPartnerOutreach` becomes false even if prior approvals remain. Originators may always revoke an approval; a new approval requires source access to be restored. This workflow does not send partner invitations or contact external parties.

## Candidate-bound partner invitation governance

Migration `023_candidate_partner_invitations.sql` adds a tenant-scoped invitation ledger bound to an exact candidate revision and verified partner profile revision. Each invitation stores immutable scope and due-diligence snapshots, the invitation message, expiry, idempotency fingerprint, and source candidate hash. The recipient can read only invitations addressed to its organization; the candidate owner can read invitations it issued.

The state ledger is append-only: `sent`, `accepted`, `declined`, `confirmed`, and `withdrawn`. Only the invited partner's owner/admin can accept or decline; acceptance requires an explicit conflict declaration, and a mitigated conflict requires a mitigation plan. Only the candidate owner's owner/admin can confirm bilateral acceptance or withdraw an unconfirmed invitation. Expiry is enforced at response and confirmation time and is projected as a read-time state rather than mutating history.

Acceptance revalidates that the candidate revision is still current and unanimously approved, every source remains accessible with verified evidence, and the partner profile remains verified at the same profile timestamp. Scope, due diligence, invitation rows, and event history cannot be updated or deleted by runtime users. The runtime role has only SELECT/INSERT grants under forced RLS.
