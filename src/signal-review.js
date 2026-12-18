import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FIELDS = new Set([
  "deadline_date", "funding_amount", "programme_status_signal", "applicant_eligibility_signal"
]);
const PROGRAMME_STATUSES = new Set(["open", "upcoming", "closed", "paused"]);
const COUNTRY = /^[A-Z]{2}$/;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function boundedInteger(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function normalizeSignalValue(field, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("A normalized signal value object is required");
  }
  const onlyKeys = allowed => Object.keys(value).every(key => allowed.includes(key));
  if (field === "deadline_date") {
    if (!onlyKeys(["date"]) || typeof value.date !== "string"
      || /^\d{4}-\d{2}-\d{2}$/.test(value.date) === false
      || !Number.isFinite(Date.parse(value.date))
      || new Date(value.date).toISOString().slice(0, 10) !== value.date) {
      throw new TypeError("Deadline must be a valid ISO calendar date");
    }
    return { date: value.date };
  }
  if (field === "funding_amount") {
    const currency = typeof value.currency === "string" ? value.currency.toUpperCase() : "";
    const validCurrencies = new Set(Intl.supportedValuesOf("currency"));
    const minimum = value.minimum ?? null;
    const maximum = value.maximum ?? null;
    const validAmount = amount => amount === null
      || (typeof amount === "number" && Number.isFinite(amount) && amount >= 0);
    if (!onlyKeys(["currency", "minimum", "maximum"]) || !validCurrencies.has(currency)
      || !validAmount(minimum) || !validAmount(maximum)
      || (minimum === null && maximum === null)
      || (minimum !== null && maximum !== null && maximum < minimum)) {
      throw new TypeError("Funding amount requires a valid ISO currency and a valid minimum or maximum");
    }
    return { currency, minimum, maximum };
  }
  if (field === "programme_status_signal") {
    if (!onlyKeys(["status"]) || !PROGRAMME_STATUSES.has(value.status)) {
      throw new TypeError("Unsupported programme status");
    }
    return { status: value.status };
  }
  if (field === "applicant_eligibility_signal") {
    const text = typeof value.text === "string" ? value.text.trim() : "";
    if (!onlyKeys(["text", "applicantTypes", "geographies"])
      || (value.applicantTypes !== undefined && !Array.isArray(value.applicantTypes))
      || (value.geographies !== undefined && !Array.isArray(value.geographies))) {
      throw new TypeError("Eligibility signal has an invalid shape");
    }
    const applicantTypes = [...new Set((value.applicantTypes ?? [])
      .map(item => typeof item === "string" ? item.trim().toLowerCase() : "")
      .filter(Boolean))];
    const geographies = [...new Set((value.geographies ?? [])
      .map(item => typeof item === "string" ? item.trim().toUpperCase() : "")
      .filter(Boolean))];
    if (!text || text.length > 2000 || applicantTypes.length > 20
      || applicantTypes.some(item => item.length > 80)
      || geographies.length > 30
      || geographies.some(item => item !== "GLOBAL" && !COUNTRY.test(item))) {
      throw new TypeError("Eligibility signal is invalid");
    }
    return { text, applicantTypes, geographies };
  }
  throw new TypeError("Unsupported funding signal field");
}

export async function listOpportunitySignalReviewQueue(pool, { limit = 50, offset = 0, field = null } = {}) {
  const safeLimit = boundedInteger(limit, 50, 1, 100);
  const safeOffset = boundedInteger(offset, 0, 0, 1_000_000);
  if (field !== null && !FIELDS.has(field)) throw new TypeError("Unsupported funding signal field");
  const parameters = field ? [field, safeLimit + 1, safeOffset] : [safeLimit + 1, safeOffset];
  const whereField = field ? "AND candidate.field = $1" : "";
  const limitParameter = field ? "$2" : "$1";
  const offsetParameter = field ? "$3" : "$2";
  const result = await pool.query(
    `SELECT candidate.id, candidate.opportunity_id, candidate.source_snapshot_id,
            candidate.field, candidate.candidate_value, candidate.evidence_excerpt,
            candidate.extraction_method, candidate.extraction_version,
            candidate.source_content_hash, candidate.source_text_sha256, candidate.created_at,
            opportunity.name AS opportunity_name, opportunity.external_id,
            funder.name AS funder_name, snapshot.source_url, snapshot.captured_at,
            snapshot.content_hash AS snapshot_content_hash
       FROM opportunity_signal_candidates candidate
       JOIN opportunities opportunity ON opportunity.id = candidate.opportunity_id
       LEFT JOIN funders funder ON funder.id = opportunity.funder_id
       JOIN opportunity_snapshots snapshot ON snapshot.id = candidate.source_snapshot_id
      WHERE candidate.review_status = 'pending'
        AND candidate.source_snapshot_id = (
          SELECT latest.id FROM opportunity_snapshots latest
           WHERE latest.opportunity_id = candidate.opportunity_id
           ORDER BY latest.captured_at DESC, latest.id DESC LIMIT 1
        )
        AND opportunity.source_health_status = 'reachable'
        ${whereField}
      ORDER BY candidate.created_at ASC, candidate.id ASC
      LIMIT ${limitParameter} OFFSET ${offsetParameter}`,
    parameters
  );
  const hasMore = result.rows.length > safeLimit;
  return {
    data: hasMore ? result.rows.slice(0, safeLimit) : result.rows,
    limit: safeLimit,
    offset: safeOffset,
    hasMore
  };
}

function validateReview(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Review input must be an object");
  if (typeof input.candidateId !== "string" || !UUID.test(input.candidateId)) throw new TypeError("A valid candidate UUID is required");
  if (typeof input.reviewer !== "string" || !input.reviewer.trim() || input.reviewer.length > 255) throw new TypeError("A reviewer identity is required");
  if (!["verified", "disputed", "rejected"].includes(input.decision)) throw new TypeError("Unsupported signal review decision");
  if (typeof input.note !== "string" || input.note.trim().length < 1 || input.note.length > 2000) throw new TypeError("A review rationale of 1-2,000 characters is required");
  if (typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey)) throw new TypeError("A UUID idempotency key is required");
  return {
    candidateId: input.candidateId,
    reviewer: input.reviewer.trim(),
    decision: input.decision,
    note: input.note.trim(),
    idempotencyKey: input.idempotencyKey,
    normalizedValue: input.decision === "verified" ? input.normalizedValue : null
  };
}

export async function decideOpportunitySignal(pool, input) {
  const review = validateReview(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `opportunity-signal-review-request:${review.idempotencyKey}`
    ]);
    const fingerprint = createHash("sha256").update(canonicalJson({
      candidateId: review.candidateId,
      reviewer: review.reviewer,
      decision: review.decision,
      normalizedValue: review.normalizedValue,
      note: review.note
    })).digest("hex");
    const previous = await client.query(
      `SELECT candidate_id, reviewer, decision, request_fingerprint
         FROM opportunity_signal_review_events
        WHERE idempotency_key = $1 LIMIT 1`,
      [review.idempotencyKey]
    );
    if (previous.rows[0]) {
      const event = previous.rows[0];
      if (event.candidate_id !== review.candidateId || event.reviewer !== review.reviewer
        || event.decision !== review.decision || event.request_fingerprint !== fingerprint) {
        const error = new Error("opportunity_signal_review_idempotency_key_reused");
        error.code = "OPPORTUNITY_SIGNAL_REVIEW_IDEMPOTENCY_KEY_REUSED";
        throw error;
      }
      const signal = await client.query(
        "SELECT id FROM opportunity_signals WHERE candidate_id = $1",
        [review.candidateId]
      );
      await client.query("COMMIT");
      return {
        candidateId: review.candidateId,
        decision: review.decision,
        signalId: signal.rows[0]?.id ?? null,
        replayed: true
      };
    }

    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `opportunity-signal-review-candidate:${review.candidateId}`
    ]);
    const selected = await client.query(
      `SELECT candidate.id, candidate.opportunity_id, candidate.source_snapshot_id,
              candidate.field, candidate.source_content_hash, candidate.review_status,
              opportunity.source_health_status, snapshot.source_url, snapshot.captured_at::text AS captured_at
         FROM opportunity_signal_candidates candidate
         JOIN opportunities opportunity ON opportunity.id = candidate.opportunity_id
         JOIN opportunity_snapshots snapshot ON snapshot.id = candidate.source_snapshot_id
        WHERE candidate.id = $1
        FOR UPDATE OF candidate`,
      [review.candidateId]
    );
    const candidate = selected.rows[0];
    if (!candidate) {
      const error = new Error("opportunity_signal_candidate_not_found");
      error.code = "OPPORTUNITY_SIGNAL_CANDIDATE_NOT_FOUND";
      throw error;
    }
    if (candidate.review_status !== "pending") {
      const error = new Error("opportunity_signal_candidate_already_reviewed");
      error.code = "OPPORTUNITY_SIGNAL_CANDIDATE_ALREADY_REVIEWED";
      throw error;
    }
    if (candidate.source_health_status !== "reachable") {
      const error = new Error("opportunity_signal_source_not_reachable");
      error.code = "OPPORTUNITY_SIGNAL_SOURCE_NOT_REACHABLE";
      throw error;
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `opportunity-source-refresh:${candidate.opportunity_id}`
    ]);
    const latest = await client.query(
      `SELECT id FROM opportunity_snapshots
        WHERE opportunity_id = $1
        ORDER BY captured_at DESC, id DESC LIMIT 1`,
      [candidate.opportunity_id]
    );
    if (latest.rows[0]?.id !== candidate.source_snapshot_id) {
      const error = new Error("opportunity_signal_candidate_superseded");
      error.code = "OPPORTUNITY_SIGNAL_CANDIDATE_SUPERSEDED";
      throw error;
    }
    const normalizedValue = review.decision === "verified"
      ? normalizeSignalValue(candidate.field, review.normalizedValue)
      : null;

    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `opportunity-signal-current:${candidate.opportunity_id}:${candidate.field}`
    ]);
    await client.query(
      "SELECT set_config('app.opportunity_signal_review_request_id', $1, true), set_config('app.opportunity_signal_review_actor', $2, true), set_config('app.opportunity_signal_review_fingerprint', $3, true)",
      [review.idempotencyKey, review.reviewer, fingerprint]
    );
    await client.query(
      `INSERT INTO opportunity_signal_review_events
        (candidate_id, opportunity_id, source_snapshot_id, reviewer, decision,
         normalized_value, note, idempotency_key, request_fingerprint)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [candidate.id, candidate.opportunity_id, candidate.source_snapshot_id,
        review.reviewer, review.decision,
        normalizedValue === null ? null : JSON.stringify(normalizedValue),
        review.note, review.idempotencyKey, fingerprint]
    );
    await client.query(
      `UPDATE opportunity_signal_candidates
          SET review_status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
        WHERE id = $1 AND review_status = 'pending'`,
      [candidate.id, review.decision, review.reviewer, review.note]
    );
    let signalId = null;
    if (review.decision === "verified") {
      await client.query(
        `UPDATE opportunity_signals
            SET is_current = false
          WHERE opportunity_id = $1 AND field = $2 AND is_current = true`,
        [candidate.opportunity_id, candidate.field]
      );
      const signal = await client.query(
        `INSERT INTO opportunity_signals
          (opportunity_id, candidate_id, source_snapshot_id, field, normalized_value,
           source_content_hash, source_url, source_captured_at, verified_by, verified_at, is_current)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,now(),true)
         RETURNING id`,
        [candidate.opportunity_id, candidate.id, candidate.source_snapshot_id,
          candidate.field, JSON.stringify(normalizedValue), candidate.source_content_hash,
          candidate.source_url, candidate.captured_at, review.reviewer]
      );
      signalId = signal.rows[0].id;
    }
    await client.query("COMMIT");
    return { candidateId: candidate.id, decision: review.decision, signalId, replayed: false };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function listOpportunitySignals(pool, opportunityId) {
  if (typeof opportunityId !== "string" || !opportunityId.trim() || opportunityId.length > 100) {
    throw new TypeError("A valid opportunity ID is required");
  }
  const result = await pool.query(
    `SELECT signal.id, signal.field, signal.normalized_value,
            signal.source_content_hash, signal.source_url,
            signal.source_captured_at AS captured_at, signal.verified_at
       FROM opportunities opportunity
       JOIN opportunity_signals signal ON signal.opportunity_id = opportunity.id
      WHERE (opportunity.id::text = $1 OR opportunity.external_id = $1)
        AND signal.is_current = true
      ORDER BY signal.field ASC`,
    [opportunityId.trim()]
  );
  return { data: result.rows };
}

export async function listOpportunitySignalReviewHistory(pool, candidateId, { limit = 50, offset = 0 } = {}) {
  if (typeof candidateId !== "string" || !UUID.test(candidateId)) {
    throw new TypeError("A valid signal candidate UUID is required");
  }
  const safeLimit = boundedInteger(limit, 50, 1, 100);
  const safeOffset = boundedInteger(offset, 0, 0, 1_000_000);
  const result = await pool.query(
    `SELECT event.id, event.candidate_id, event.opportunity_id,
            event.source_snapshot_id, event.reviewer, event.decision,
            event.normalized_value, event.note, event.idempotency_key,
            event.request_fingerprint, event.created_at,
            candidate.field, candidate.candidate_value, candidate.evidence_excerpt,
            candidate.extraction_method, candidate.extraction_version, candidate.source_text_sha256,
            snapshot.source_url, snapshot.content_hash, snapshot.captured_at
       FROM opportunity_signal_review_events event
       JOIN opportunity_signal_candidates candidate
         ON candidate.id = event.candidate_id
        AND candidate.opportunity_id = event.opportunity_id
        AND candidate.source_snapshot_id = event.source_snapshot_id
       JOIN opportunity_snapshots snapshot
         ON snapshot.id = event.source_snapshot_id
        AND snapshot.opportunity_id = event.opportunity_id
      WHERE event.candidate_id = $1
      ORDER BY event.created_at DESC, event.id DESC
      LIMIT $2 OFFSET $3`,
    [candidateId, safeLimit + 1, safeOffset]
  );
  const hasMore = result.rows.length > safeLimit;
  return {
    data: hasMore ? result.rows.slice(0, safeLimit) : result.rows,
    limit: safeLimit,
    offset: safeOffset,
    hasMore
  };
}
