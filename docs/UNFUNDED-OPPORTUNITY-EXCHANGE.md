# Unfunded Opportunity Exchange — domain foundation

## Product boundary

The exchange starts from verified, institution-submitted needs rather than existing grant listings. It must not manufacture needs, infer consent, expose private submissions, imply funder intent, or represent a concept as an announced grant.

## Initial domain workflow

1. An organization submits a need with a problem statement, category, geography, requested capabilities, optional beneficiary estimate, optional budget range, and evidence references.
2. Every submission is stored as private. An organization owner or admin must create a separate, purpose-bound, expiring consent event before a need may be considered for `consortium` or `public` sharing.
3. Submitted evidence starts in pending state. An OIDC-allowlisted independent curator records a verified, disputed, or rejected decision in an append-only review ledger. Only needs with at least one verified evidence reference are eligible for candidate clustering.
4. The deterministic clusterer requires different organizations and explainable overlap across category, geography, capability tags, and text.
5. A cluster is a candidate for human review. It is not a finding that the needs are identical.
6. Funder signals are ranked only when their evidence is verified. Scores measure observed alignment, never funding probability or private intent.
7. Program concepts are drafts. No institution, funder, company, or university is committed until it separately consents.

## Trust model

- Need intake always stores `private`; a client cannot set `consortium` or `public` while submitting a need.
- Only organization owners and admins may grant a separate consent for a specific need, scope, purpose, and expiry (maximum 366 days).
- Consent grants and revocations are append-only, idempotent events. A later revocation supersedes an earlier grant; expired grants are inactive.
- Consortium consent records a bounded audience organization list but does not itself create membership or expose data to recipients.
- Source owners/admins may invite only organizations named in the current active consortium consent. Recipients must accept or decline through an owner/admin identity.
- Invitations expire no later than their consent and within 30 days. Duplicate active invitations are rejected; invitation, response, and revocation events are append-only and idempotent.
- A recipient can read a need only through the consent-aware shared-needs API when the current consent is active, the consortium invitation is accepted and unexpired (or the scope is public), and at least one evidence reference is independently verified.
- `public` scope means discoverable to authenticated organizations in the network, not anonymous access from the public internet.
- Network insights aggregate public-scope needs only, across fixed category and geography buckets. A bucket is released only when at least five distinct source organizations contribute. Exact organization counts, need counts, identifiers, and arbitrary user-selected filters are not exposed; beneficiary and urgency measures are returned as coarse bands.
- RLS permits recipient organizations to read only submitted shared needs and verified evidence references. Pending, disputed, and rejected evidence remains hidden. Revocation, expiry, or consent renewal invalidates access tied to an older consent event.
- Public graph results exclude private and consortium-only needs.
- Network graph results may include consortium-shared needs only in a consent-controlled audience.
- Evidence URLs must use HTTPS and include a SHA-256 content hash and explicit evidence type/review status.
- Submitters cannot self-verify evidence. Curator decisions require a reviewer identity, a non-empty rationale, and an idempotency key; evidence content and source hashes are not editable by the reviewer role.
- Unknown beneficiary counts and budgets remain null; zero is not a substitute for missing data.
- Currency values are never summed across currencies or converted without a dated, attributable FX source.
- Every computed alignment score exposes components and source provenance.
- Human verification is required before a candidate cluster becomes a program concept presented externally.
- The current domain module is deterministic and does not call an LLM or external source.

## Initial algorithm: need-cluster-v2-multilingual-aliases

For needs in the same category, a candidate pair is scored from:
- Geography overlap: 20%.
- Requested capability overlap: 45%.
- Problem/title token Jaccard similarity: 35%.

Pairs below the configured threshold are not linked. Needs from the same organization are not used to establish cross-organization demand. Clusters must contain at least two distinct organizations.

This is an explainable baseline, not a validated scientific similarity model. Thresholds require calibration against reviewed examples and false-positive/false-negative measurement before production claims.

The current `need-cluster-v2-multilingual-aliases` release also normalizes a deliberately curated set of Arabic and Turkish category/capability phrases into English concept keys. This improves recall for those reviewed aliases only; it is not general translation, does not infer arbitrary semantic equivalence, and must be expanded through reviewed terminology datasets and benchmark evaluation.

## Funder signal ranking

The initial deterministic alignment score combines priority-tag overlap, sector alignment, geography alignment, source type, and evidence freshness. Only verified HTTPS signals with SHA-256 hashes are ranked. The result explicitly lists what it does not establish: an unannounced grant, available budget, funder intent to award, eligibility, or award probability.

## Competitive position

The adjacent market already includes grant prospecting and lifecycle systems, configurable grantmaker workflows, challenge-prize operators, and open-innovation challenge networks. OpenGrantAtlas should differentiate through the evidence-governed formation of cross-organization demand and draft multi-party programs—not by claiming that challenge prizes or innovation marketplaces do not exist.

## Release gates still required

- PostgreSQL persistence and RLS for partner capabilities, funder signals, and program concepts.
- Privacy-preserving cross-tenant aggregate graph queries with minimum cohort thresholds and anti-reidentification controls.
- Curator verification workflow for public funder signals.
- Human review and explainability UI for cluster membership.
- Calibrated clustering evaluation using independently reviewed cases.
- Operational source refresh, retention, privacy, and deletion policies.
- Partner invitation and acceptance workflows are implemented for consortium needs; consent-aware data access and no implicit membership remain separate gates.

## Need readiness and curator prioritisation

The need-readiness-v1 assessment ranks the documentary completeness of a need, not the importance of its beneficiaries or its likelihood of receiving funding. Its 100-point score is decomposed into verified evidence breadth (30), evidence freshness (20), problem definition (20), delivery scope (15), and planning transparency (15). Source-host diversity is measured by distinct HTTPS hostnames; host diversity is only a proxy and does not prove publisher independence among verified references; missing observation dates receive no freshness points. Unknown budgets and beneficiary counts remain unknown and are surfaced as gaps.

Self-reported urgency is displayed separately and is never blended into documentary readiness. The assessment is included on each tenant-owned record returned by GET /api/needs as the readiness object. The stable ranking helper is intended to help human curators decide which records need review or evidence collection first. It does not establish funder intent, eligibility, funding availability, implementation feasibility, or social impact. The algorithm is versioned and must be calibrated against reviewed records before external performance claims.
