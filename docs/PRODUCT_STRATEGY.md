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
1. Governed amendments to the source-need and originator set when a candidate changes who it represents.
2. Independent impact verification, evaluator independence, and stronger outcome methodology/attribution controls.
3. Broader global funding-source coverage, publisher registry synchronization, taxonomy governance, currency-aware aggregation, and funding-flow analytics beyond the implemented IATI Datastore v3 ingestion.
4. Production identity and key management, threat modeling, independent security review, load/chaos testing, and disaster-recovery exercises.
5. Tenant export/retention workflows, usage metering, billing, and organization administration before commercial launch.

## 5. Competitive product principle

OpenGrantAtlas should not claim to be the largest grants database. Its defensible asset should be the quality and governance of the graph connecting **unmet demand → originator consent → candidate opportunity → verified funder signal → verified implementer → explicit coalition acceptance → delivery evidence → measured outcomes**.

A candidate is not a project; a match is not consent; a partner profile is not capacity; capacity is not a reservation; funder interest is not a commitment; an award is not proof of impact.


## Opportunity candidate governance

Verified needs can be combined into a persistent candidate with an immutable revision and an explicit set of originating organizations. Every originator must approve the exact revision hash before external partner engagement. Revision edits use expected-version concurrency, create a new immutable snapshot, and reset lifecycle state to awaiting consent so all originators must approve again. The first revision workflow keeps the source-need and originator set fixed; changing that set requires a separately governed amendment.

## Candidate-bound partner engagement and negotiation

Partner invitations are bound to the exact approved candidate revision, partner profile fingerprint, scope snapshot, due-diligence snapshot, and expiry. The partner explicitly accepts or declines and declares conflict status; the candidate owner separately confirms. After confirmation, either party may submit an immutable scope proposal. Counter-proposals alternate between parties, and the final accepted proposal is the only one eligible to become an agreement.

## Coalition execution and evidence-backed outcomes

A final accepted scope becomes an immutable agreement. The originator and partner must separately approve it before the execution workspace is created. The workspace contains assigned milestones, lifecycle events, HTTPS evidence references with SHA-256 hashes, counterparty evidence review, and outcome reports linked to accepted evidence. Reported outcomes are not labelled independently verified and are not presented as causal impact.

## Funder interest, commitments, and disbursement evidence

Funder interest is a non-binding event tied to a specific approved candidate revision. Due diligence, indicative terms, proposed amounts, recipient acceptance, executed agreements, scheduled installments, paid events, and reversals are recorded as separate lifecycle facts. A commitment is treated as executed only after the recipient accepts the proposal and both parties confirm the same agreement evidence hash. Installments are constrained by the executed commitment amount and currency. Paid status requires a transfer reference and immutable HTTPS evidence hash. OpenGrantAtlas records the evidence and audit trail; it does not initiate bank transfers or create legal signatures.

## Product boundary and remaining proof

The product now connects the path from independently evidenced unmet need through candidate approval, partner negotiation, governed execution, funder commitment, and disbursement evidence. The remaining gates are source-set amendments, independent impact verification, scheduled global ingestion, commercial administration, and production security/recovery assurance. These gates must be implemented and verified before describing the platform as production-complete.

## Demand-readiness intelligence

OpenGrantAtlas distinguishes the quality of a need record from its urgency. The deterministic need-readiness-v1 assessment explains evidence corroboration, evidence age, problem specificity, delivery-scope definition, and budget/beneficiary transparency. Curator queues can use this signal to prioritise evidence work without presenting a readiness score as a funding prediction or social-impact ranking.
