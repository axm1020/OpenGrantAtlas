# IATI Interoperability and Funding-Flow Evidence

## Purpose

OpenGrantAtlas can consume structured IATI activity records as a separate evidence stream for understanding published development-finance activity. This is not a grant catalogue import: an activity is not an open funding call, and a transaction is not proof that a specific need has been funded.

## Current implementation

`src/iati-interoperability.js` normalizes an IATI activity JSON-shaped record into:
- Stable IATI activity identifier and reporting organization.
- Publisher-reported activity title, description, status code, and planned/actual dates.
- Recipient-country and sector codes with their publisher-reported percentage values.
- Separate transaction records for commitment (transaction type 2), disbursement (type 3), and expenditure (type 4).
- Provider/receiver organization references, currency, date, amount, and a deterministic SHA-256 hash of the original input.
- Explicit limitations preventing absence-of-data, grant availability, eligibility, or funded-need claims.

Invalid or incomplete transaction rows are excluded rather than silently repaired. Unknown transaction types are not coerced into a financing stage. Source values are preserved as reported; this adapter does not translate, infer, or verify them.

The scheduled connector is implemented in `src/iati-datastore-client.js` and `src/iati-scheduler.js`. It uses the IATI Datastore v3 activity endpoint with the structured `iati_json` response, the required API subscription header, bounded pagination, fixed-host requests, retry handling, and no user-supplied URL fetches. The worker persists immutable raw snapshots, normalized activity facts, and separate commitment/disbursement/expenditure transaction rows. Content hashes deduplicate unchanged publisher records while preserving later revisions.

The scheduler uses a durable source registry, lease-based worker claims, run history, request logs, resumable page offsets, a database advisory lock shared across all sources using the same API key, a global minimum request spacing, and a rolling seven-day quota. Defaults are intentionally aligned with the IATI Exploratory subscription: one request every 12 seconds and no more than 100 calls in seven days across all sources. Each source can also have a stricter per-source weekly budget. The worker disables hidden HTTP retries so every API call is counted and logged; failed requests are retried by a later scheduled run. Page size is capped at 1,000. A Full Access subscription can be configured with a higher global weekly limit after IATI approval.

The connector is code-complete but not live until deployment supplies an IATI API key, worker/admin database credentials, and at least one active source definition. No key is stored in the repository or in the source registry.


## Data-quality and trust rules

1. Treat IATI records as publisher-reported, not independently verified facts.
2. Preserve the original source payload and hash when persisting an ingestion.
3. Track publisher, capture time, source URL, schema version, and subsequent revisions.
4. Never sum values across currencies without an explicit FX source, date, and conversion policy.
5. Keep commitment, disbursement, and expenditure distinct.
6. Do not infer that a missing transaction means no financing exists.
7. Do not infer that an activity is accepting applications or that an organization is eligible.
8. A relationship between an activity and an unfunded need is a reviewable evidence lead, not proof of funding coverage.

## Next integration gates

- Add currency-aware aggregation with source-date FX evidence and revision handling; never silently convert or sum mixed currencies.
- Build human-reviewable need-to-activity relationship candidates; require originator review before marking any need as covered.
- Add publisher registry synchronization, broader global funding sources, source taxonomy governance, and freshness dashboards.
- Add a TOSSD adapter only after its code lists and semantics are mapped independently; do not force incompatible records into IATI fields.
- Run the scheduler in production only after API subscription, worker/admin database roles, secret storage, alerting, and operational ownership are configured.

## External standards context

IATI's 2026–2030 strategy emphasizes data use, quality, and interoperability with other development-finance systems. Its December 2026 Members' Assembly discussed interoperability with TOSSD and related initiatives. The IATI Standard provides machine-readable activity and transaction data. These developments reinforce the product strategy: OpenGrantAtlas should be a governed interoperability and opportunity-formation layer, not another isolated directory.

References:
- IATI 2026 Members' Assembly (14 December 2026): https://iatistandard.org/en/news/members-join-annual-meeting-2026/
- African Development Bank and IATI country data dialogue (17 December 2026): https://www.afdb.org/en/news-and-events/press-releases/african-development-bank-iati-convene-seven-99507
- IATI overview and machine-readable standard: https://www.publishwhatyoufund.org/why-it-matters/faqs/
