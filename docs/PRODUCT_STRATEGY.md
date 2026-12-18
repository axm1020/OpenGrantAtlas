# OpenGrantAtlas Product Strategy: The Unfunded Opportunity Exchange

**Research snapshot:** 18 December 2026  
**Product thesis:** Build the infrastructure that turns independently evidenced unmet needs into consent-governed, fundable, implementable opportunities. Do not compete by copying grant search, AI proposal writing, or generic eligibility scoring.

## 1. Market landscape

This is a capability comparison based on public product descriptions, not an exhaustive audit or a claim about private product roadmaps.

| Platform | Publicly described strengths | Strategic boundary for OpenGrantAtlas |
| --- | --- | --- |
| Instrumentl | Grant discovery, funder matching, proposal drafting, collaboration, post-award budgets, and grant-spend tracking. Its public site describes hundreds of thousands of funder profiles and tens of thousands of active RFPs. | Do not duplicate the grant-application operating system. Start upstream of the application: evidence-backed unmet demand and multi-party opportunity formation. |
| Devex Funding Platform | Funding intelligence across hundreds of sources, early funding pipeline news, awards/shortlists, analyst insight, and partner discovery across a large development-organization network. | Do not position as a larger funding feed. Connect needs to implementers and funders, then govern how a new coalition is formed. |
| Impala Philanthropy Hubs | Sector/geography-specific views of philanthropic organizations, funding flows, and trends, built around curated taxonomies and research frameworks. | Build a cross-sector, cross-border demand graph with organization-controlled evidence and consent, not only a funding-flow map. |

## 2. The unmet data problem

Funding transparency remains incomplete. A December 2026 transparency review reported weaknesses in completeness, timeliness, and impact reporting; it found that project-level results and evaluations were rarely published consistently. This creates an opportunity for OpenGrantAtlas to make implementation outcomes and evidence provenance first-class data rather than treating award announcements as the end of the lifecycle.

## 3. Differentiation to build and defend

### A. Global Unfunded Needs Graph
- Normalize needs by taxonomy, geography, beneficiary group, urgency, capability, budget basis, and evidence quality.
- Link related needs only when source organizations and evidence support the relationship.
- Preserve source-level provenance and confidence; never turn similarity into a factual claim.
- Suppress small cohorts and sensitive locations in public aggregates.

### B. Demand Formation and Opportunity Genesis
- Detect multi-organization demand clusters.
- Preserve each originating need and its owner.
- Compose candidate opportunities from verified funding signals and evidenced delivery capabilities.
- Version candidate snapshots and require each originator's explicit approval before partner outreach.
- Keep candidate status, funder engagement, partner engagement, and funding status separate.

### C. Consent-Governed Coalition Exchange
- Bind each invitation to a specific candidate, partner, scope, due-diligence package, expiry, and idempotency key.
- Require explicit bilateral acceptance and preserve declines, withdrawals, and revocations.
- Check conflicts of interest before a partner is proposed or accepted.
- Treat capacity as a time-bounded declaration; never infer availability or reserve capacity.
- Expose cross-tenant capacity only through explicit, revocable consent and a minimized public projection.

### D. Funder Participation and Capital Formation
- Let funders publish verified priorities, geographies, instruments, constraints, and programme status.
- Allow funders to express interest in a candidate without implying an award or commitment.
- Track diligence, indicative interest, formal commitment, agreement, disbursement, and reporting as distinct states.
- Preserve amounts, currencies, dates, conditions, and evidence at each stage.

### E. Outcomes and Impact Evidence Graph
- Track milestones, outputs, outcomes, beneficiaries, geography, evidence, and independent evaluations.
- Link funding and implementation events to results without treating correlation as attribution.
- Support machine-readable exchange and interoperability with relevant public-data standards such as IATI where appropriate.
- Publish privacy-safe aggregates with suppression, provenance, and methodology.

### F. Trust, integrity, and governance
- Tenant isolation, data minimization, explicit purpose-bound consent, revocation, audit history, immutable evidence snapshots, reviewer independence, and conflict disclosure.
- Separate verified facts, self-declared facts, inferred matches, human decisions, and commercial commitments.
- Provide export, deletion/retention controls, incident response, backup/restore tests, and independent security review.

## 4. Product gaps that remain open

The current implementation has partner ranking, opportunity-formation logic, tenant-owned partner profiles, curator verification, conflict declarations, and private time-bounded capacity declarations. It does **not** yet constitute the complete exchange.

Release-critical gaps:
1. Candidate persistence, immutable initial revisions, unanimous revision-bound approvals, and versioned title/concept supersession are implemented. Source-need membership changes still require a separately governed amendment.
2. Candidate-bound verified partner invitations and bilateral, append-only scope negotiation with immutable counter-proposals and conflict-declared acceptance are implemented.
3. Accepted scope can be converted to a dual-party approved agreement. The agreement then creates an immutable execution workspace with milestones, counterparty evidence review, and evidence-linked outcome reporting. Financial commitments/disbursements and independent impact verification remain separate delivery gates. Versioned title/concept supersession is now implemented with stale-write protection and renewed originator approval; governed source-need/originator-set amendments remain open.
2. Record approval from every originating organization before external partner engagement.
3. Build candidate-bound partner invitations with scope, due diligence, accept/decline, revoke, and expiry.
4. Create a consent-aware, privacy-minimized cross-tenant capacity projection.
5. Add funder interest and commitment lifecycle without conflating interest with funding.
6. Add delivery milestones, evidence, outcomes, and impact reporting.
7. Build reliable source coverage, refresh, change detection, provenance, and taxonomy governance.
8. Complete production identity/database configuration, threat modeling, independent security review, load tests, and disaster-recovery exercises.
9. Add tenant export/retention workflows, usage metering, billing, and organization administration before commercial launch.

## 5. Competitive product principle

OpenGrantAtlas should not claim to be the largest grants database. Its defensible asset should be the quality and governance of the graph connecting **unmet demand → originator consent → candidate opportunity → verified funder signal → verified implementer → explicit coalition acceptance → delivery evidence → measured outcomes**.

A candidate is not a project; a match is not consent; a partner profile is not capacity; capacity is not a reservation; funder interest is not a commitment; an award is not proof of impact.


## Opportunity candidate governance

The candidate workspace now persists an immutable first revision for each candidate assembled from accessible, independently evidence-verified needs. It records the originating organizations and requires an owner/admin decision from every originator against the exact revision SHA-256. Approval and revocation are append-only; readiness is revoked when any originator withdraws approval or source-sharing consent expires, is revoked, or loses verified evidence. The candidate is marked approved only when every originator has an active approval for the same version and snapshot.

This is an approval gate, not partner outreach: candidate-bound partner invitations, scope negotiation, due diligence, bilateral acceptance, and expiry/withdrawal remain separate implementation gates. Revision editing and re-approval after material changes are also pending.


## Candidate-to-partner engagement gate

Candidate-originator approval now leads into a controlled invitation workflow rather than automatic outreach. A lead organization can invite only a verified, discoverable partner against the exact approved candidate revision. The invitation freezes scope and due-diligence snapshots, binds the partner profile revision, and expires. The partner must explicitly accept or decline and attest to conflict status; the candidate owner must separately confirm acceptance. Acceptance revalidates originator approvals, source consent/evidence, and partner verification. This creates a recorded bilateral engagement decision, but does not yet reserve capacity, negotiate amendments, send external messages, or start delivery tracking.
