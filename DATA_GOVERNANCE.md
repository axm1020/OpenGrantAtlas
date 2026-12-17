# Data governance

## Purpose and scope

OpenGrant Atlas organizes public funding-programme information and helps teams compare project characteristics against recorded programme criteria. It does not determine legal eligibility, guarantee an award, or replace advice from the funder.

## Opportunity record rules

Each opportunity should retain:

- a stable internal identifier;
- the funder and programme name;
- an official HTTPS source URL;
- an application URL only when verified from an official source;
- programme status, separate from verification status;
- deadline and amount only when supported by the source;
- applicant types, themes, and recorded requirements;
- last verification time, next review time, and source fingerprint.

Programme status and verification status are distinct. An opportunity can be marked open while its supporting evidence is stale or disputed.

## Verification lifecycle

Allowed programme statuses:

- `unverified`
- `upcoming`
- `open`
- `closed`
- `paused`
- `archived`

Allowed verification states:

- `unverified`
- `verified`
- `stale`
- `disputed`

A record may be marked verified only after a reviewer or trusted ingestion workflow has checked the official source and recorded the verification time. A successful HTTP fetch alone is not proof that a deadline, amount, or eligibility rule is correct.

The database schema supports source snapshots, fingerprints, and review timestamps. An opt-in HTTP reachability monitor stores immutable response snapshots and marks previously verified records stale when the captured response changes or the source becomes unreachable. It does not semantically extract facts or automatically re-verify deadlines, amounts, or eligibility; a human review queue remains unimplemented.

## Source provenance

- Prefer official funder or programme pages over third-party summaries.
- Preserve the exact source URL and capture time.
- Store content hashes and extraction-version metadata for reproducibility.
- Never silently overwrite conflicting programme information.
- Keep a review trail when source facts change.
- Clearly label inferred or incomplete fields; do not fabricate missing values.

## Project evidence

Project evidence references must use HTTPS. Users should submit public, shareable URLs only; they must not include passwords, bearer tokens, private access links, or confidential documents in a public URL.

The current API stores evidence references and optional content hashes. It does not download, scan, or independently validate the content behind each URL. A URL's presence is not proof that its contents are authentic or complete.

## Matching and decision integrity

- Scores are deterministic, explainable prioritisation signals.
- Each score exposes criterion-level points and review blockers.
- Geographic and legal eligibility are not inferred from client input.
- Matching does not predict funding outcomes.
- Persisted match runs record the algorithm version and input/catalogue fingerprints.
- Changes to scoring weights or logic require a new algorithm version.

## Personal and organizational data

Collect only information needed to manage a project and its funding evidence. Tenant records are isolated by organization context and database row-level security when PostgreSQL mode is configured.

The product does not yet implement organization self-service provisioning, full retention/deletion controls, or an end-user privacy export workflow. Do not use the current JSON mode for sensitive customer data or multi-tenant production workloads.

## Retention and correction

Operational policy should provide:

- correction requests for inaccurate opportunity records;
- a documented review and dispute process;
- retention periods for project evidence and match history;
- export and deletion procedures consistent with legal obligations;
- backup retention and verified restoration.

These operational controls require implementation before enterprise production use.
