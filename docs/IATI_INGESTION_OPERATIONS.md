# IATI Ingestion Operations

## Deployment prerequisites

The IATI Datastore v3 API requires an API Gateway subscription key. Store the key in the deployment secret manager as `IATI_DATASTORE_API_KEY`; never place it in Git, source configuration rows, logs, or support tickets.

Set `IATI_GATEWAY_KEY_ID` to a stable, non-secret identifier for the configured API subscription (for example, `primary`). All workers using the same subscription must use the same identifier so the shared rolling quota and advisory lock cover every source. Keep the identifier unchanged when rotating the API key; assign a new identifier only when switching to a separate subscription with its own quota. Never place the API key itself in the database or logs.

Use two separate PostgreSQL login roles:

- The scheduler login must inherit `opengrant_ingestion_worker`. Supply its connection string as `IATI_INGESTION_DATABASE_URL`.
- The source-administration login must inherit `opengrant_ingestion_admin`. Supply its connection string only to source administration commands as `IATI_INGESTION_ADMIN_DATABASE_URL`.

The worker role can claim jobs, write run/request logs, and insert immutable snapshots and transaction facts. The administration role can configure sources and reset their checkpoints. Neither role is the web application's tenant runtime role.

Provision the two dedicated login roles after applying migration 027. Run the bootstrap script as a database administrator, supplying existing login-role names:

```bash
psql "$DATABASE_ADMIN_URL" \
  -v worker_login='opengrant_iati_worker_login' \
  -v admin_login='opengrant_iati_admin_login' \
  -f db/bootstrap/iati-ingestion-roles.sql
```

The script grants each login only its corresponding `NOLOGIN` capability role. Keep the worker and administrator credentials separate; do not grant either capability role to `opengrant_runtime`. Verify membership and `INHERIT` on each login role before starting either process.

## Register a source

Register a source with an IATI Datastore query that has a clear publisher or thematic scope. Do not begin with an unbounded global query on an Exploratory subscription.

```bash
IATI_INGESTION_ADMIN_DATABASE_URL='postgresql://...' npm run iati:source -- \
  --key=example-water-publisher \
  --publisher='Example Development Agency' \
  --query='reporting_org_ref:GB-GOV-1 AND recipient_country_code:KE' \
  --page-size=250 \
  --max-pages=10 \
  --interval-seconds=86400 \
  --min-request-interval-ms=1000 \
  --daily-request-limit=500 \
  --active=true
```

The source registry stores the query and scheduling controls, not the API key. Updating a source resets its page cursor and is refused while that source has an active worker lease.

## Run or schedule the worker

Run a single due-source pass:

```bash
IATI_INGESTION_DATABASE_URL='postgresql://...' \
IATI_DATASTORE_API_KEY='...' npm run iati:sync
```

Run the long-lived scheduler under a process supervisor:

```bash
IATI_INGESTION_DATABASE_URL='postgresql://...' \
IATI_DATASTORE_API_KEY='...' npm run iati:scheduler
```

The scheduler checks for due sources every 15 seconds. Each source is protected by a database lease. API calls are spaced by the configured minimum interval and constrained by the rolling 24-hour request budget. The default 1,000-millisecond interval and 500-call daily limit match the IATI Exploratory subscription quota (1 request/second, 500 requests/day). The current Full Access tier permits up to 5 requests/second and 25,000 requests/day; after approval, configure IATI_MIN_REQUEST_INTERVAL_MS=200 and IATI_DAILY_REQUEST_LIMIT=25000, then set source-level daily limits accordingly.

## Data model and operations

- `iati_ingestion_sources`: source identity, publisher, IATI query, page size, run interval, rate interval, and daily quota.
- `iati_ingestion_source_state`: lease, next run, page cursor, and last result.
- `iati_ingestion_runs`: durable success, partial, failure, and quota-deferral history.
- `iati_ingestion_requests`: immutable API request reservations counted against the shared API-key quota, including requests interrupted by worker crashes.
- `iati_ingestion_request_results`: append-only HTTP result, latency, returned-record count, and error metadata for each reserved request.
- `iati_activity_snapshots`: immutable raw publisher payloads, normalized activity, and source content hashes.
- `iati_funding_transactions`: immutable transaction facts with distinct commitment, disbursement, and expenditure stages.

A successful full scan resets the page cursor and schedules the next full refresh. A bounded partial scan stores its next offset and resumes after 30 seconds. Failed runs retain their cursor and retry after 15 minutes. Quota-deferred runs wait until the oldest request in the rolling 24-hour window expires.

The Datastore's maximum page size is 1,000. The worker uses the structured activity JSON response and does not fetch arbitrary source URLs. Raw payloads and normalized facts remain publisher-reported. Currency conversion, grant availability, eligibility, and need coverage are never inferred by ingestion.

## Production release gates

Before activating a source in production:

1. Confirm the IATI subscription tier and its allowed rate/quota.
2. Store the API key and both database URLs in a managed secret store.
3. Verify worker and admin login role membership.
4. Start with one bounded publisher query and review the first run's counts and sample snapshots.
5. Add alerts for repeated failures, stale sources, quota deferrals, and unusually large content changes.
6. Exercise worker restart, lease expiry, partial pagination resume, and database restore before enabling broad ingestion.
