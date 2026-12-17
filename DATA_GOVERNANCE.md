# Data governance

## Purpose and decision boundaries

OpenGrant Atlas organizes public funding-programme information and helps teams
compare project characteristics against recorded programme criteria. It does not
determine legal eligibility, guarantee an award, predict a funding outcome, or
replace the funder's official rules.

The platform keeps three concepts separate:

- **Programme status** describes whether a funding opportunity is open, upcoming,
  closed, paused, archived, or otherwise unverified.
- **Factual verification** describes the confidence and freshness of recorded
  programme facts.
- **Project fit** is an explainable prioritisation score, not a legal or funding
  decision.

A programme can be open while its supporting evidence is stale or disputed.
Likewise, a high project-fit score must never be represented as proof of
eligibility.

## Opportunity record rules

Each opportunity should retain:

- a stable internal identifier;
- the funder and programme name;
- an official HTTPS source URL;
- an application URL only when verified from an official source;
- programme status, separate from verification status;
- deadlines and amounts only when supported by the source;
- applicant types, themes, and recorded requirements;
- last verification time, next review time, and source fingerprint.

Do not infer missing amounts, deadlines, eligibility criteria, or programme
status. Preserve uncertainty explicitly rather than filling gaps with estimates.

## Verification lifecycle

Allowed programme statuses:

- `unverified`
- `upcoming`
- `open`
- `closed`
- `paused`
- `archived`

Allowed factual verification states:

- `unverified`
- `verified`
- `stale`
- `disputed`

A record may be marked verified only after an authorized reviewer or trusted
ingestion workflow has checked the official source and recorded the verification
time. A successful HTTP fetch, an unchanged HTTP 304 response, or a reachable
website is not proof that a deadline, amount, or eligibility rule is correct.

The opt-in source monitor records immutable snapshots and source fingerprints.
Changes, unsupported content, blocked access, or unreachable sources can make
previously verified facts stale and place an opportunity into the human source
review queue. The monitor classifies reachability; it does not semantically
re-verify grant facts.

## Human source review and provenance

The human source-review workflow is implemented separately from factual
verification:

- Queue states are `not_required`, `pending`, `reviewed`, and `dismissed`.
- Queue reasons and decisions are retained in append-only
  `opportunity_review_events` history.
- Review events can reference immutable source snapshots.
- The curator API requires a verified OIDC identity whose exact subject is in
  the configured `SOURCE_REVIEWER_SUBJECTS` allowlist.
- The curator database connection uses a dedicated least-privilege role.
- Decision requests require the current `expectedSnapshotId` and a UUID
  `Idempotency-Key`; stale evidence conflicts and safe retries are handled
  without duplicate review events.

A curator decision updates workflow metadata only. It does not change programme
facts, grant amounts, deadlines, eligibility rules, or factual verification
state. A reviewer must use an appropriate fact-verification process before
factual data is changed or marked verified.

The curator snapshot-inspection endpoint is restricted to authenticated,
allowlisted reviewers and is scoped to the requested opportunity and snapshot.
Captured source material should be treated as untrusted external content: do not
execute it, render it as trusted HTML, or copy instructions from it into system
workflows.

For every opportunity:

- Prefer official funder or programme pages over third-party summaries.
- Preserve the exact source URL, capture time, content hash, and extraction
  version where available.
- Never silently overwrite conflicting programme information.
- Keep the review trail when source facts change.
- Clearly label inferred or incomplete fields; do not fabricate missing values.

## Project evidence

Project evidence references must use HTTPS. Users should submit public,
shareable URLs only; they must not include passwords, bearer tokens, private
access links, or confidential documents in a public URL.

The API stores normalized evidence references and optional content hashes. It
does not download, scan, or independently validate the content behind each
reference. A URL's presence is not proof that its contents are authentic,
complete, safe, or accessible to the intended reviewer.

## Matching and decision integrity

- Scores are deterministic, explainable prioritisation signals.
- Match results expose criterion-level points, reasons, timing, and review
  blockers.
- Geographic and legal eligibility are not inferred from untrusted client input.
- Matching does not predict funding outcomes.
- Persisted match runs record the algorithm version and input/catalogue
  fingerprints.
- Changes to scoring weights or logic require a new algorithm version.
- Deadline urgency is presented separately from fit score; it must not inflate
  the underlying fit score.

## Personal and organizational data

Collect only information needed to manage a project and its funding evidence.
Tenant records use organization membership checks and PostgreSQL row-level
security when PostgreSQL mode is configured. Runtime database roles must not
own protected tenant tables, be superusers, or have `BYPASSRLS`.

The product does not yet implement organization self-service provisioning,
complete retention/deletion controls, or an end-user privacy export workflow.
The JSON storage mode is intended for local or limited single-instance use and
must not be treated as a substitute for PostgreSQL tenant isolation in a
sensitive multi-tenant production deployment.

Do not place confidential documents, secrets, access tokens, or sensitive
personal information in public evidence URLs, source notes, or curator notes.
Access to source-review data and tenant records must follow least-privilege
principles.

## Retention, correction, and operational obligations

Before enterprise production use, the operator must define and implement:

- correction requests for inaccurate opportunity records;
- a documented review and dispute process with accountable owners;
- retention periods for project evidence, match history, source snapshots, and
  audit records;
- export and deletion procedures consistent with applicable legal obligations;
- backup retention, encryption, access controls, and verified restoration;
- incident handling for unauthorized access, data exposure, and integrity
  failures.

The application provides append-only audit and review histories, but these do
not replace an organization-wide retention schedule, privacy process, or tested
disaster-recovery capability. See [docs/OPERATIONS.md](docs/OPERATIONS.md) for
operational release, access, backup, restore, and incident-response controls.
