import { randomUUID } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECISIONS = new Set(["verified", "disputed", "rejected"]);

function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Review input must be an object");
  if (typeof input.evidenceId !== "string" || !UUID.test(input.evidenceId)) throw new TypeError("A valid evidence UUID is required");
  if (typeof input.reviewer !== "string" || !input.reviewer.trim() || input.reviewer.length > 255) throw new TypeError("A reviewer identity is required");
  if (!DECISIONS.has(input.decision)) throw new TypeError("Decision must be verified, disputed, or rejected");
  if (typeof input.note !== "string" || input.note.trim().length < 1 || input.note.length > 4000) throw new TypeError("A review note of 1-4,000 characters is required");
  if (typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey)) throw new TypeError("A UUID idempotency key is required");
  return {
    evidenceId: input.evidenceId,
    reviewer: input.reviewer.trim(),
    decision: input.decision,
    note: input.note.trim(),
    idempotencyKey: input.idempotencyKey
  };
}

export async function listNeedEvidenceReviewQueue(pool, { limit = 50, offset = 0 } = {}) {
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
  const [page, total] = await Promise.all([
    pool.query(
      `SELECT e.id, e.organization_id, e.need_id, e.source_url, e.content_hash,
              e.source_type, e.observed_at, e.submitted_by, e.created_at,
              n.title AS need_title, n.problem_statement, n.category,
              n.geographies, n.requested_capabilities, n.sharing_scope
         FROM need_evidence e
         JOIN unfunded_needs n ON n.organization_id = e.organization_id AND n.id = e.need_id
        WHERE e.review_status = 'pending'
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT $1 OFFSET $2`,
      [safeLimit, safeOffset]
    ),
    pool.query("SELECT count(*)::int AS count FROM need_evidence WHERE review_status = 'pending'")
  ]);
  const count = total.rows[0]?.count ?? 0;
  return { data: page.rows, count, limit: safeLimit, offset: safeOffset, hasMore: safeOffset + page.rows.length < count };
}

export async function decideNeedEvidence(pool, input) {
  const review = validateInput(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `need-evidence-review:${review.evidenceId}`
    ]);
    const selected = await client.query(
      `SELECT id, organization_id, content_hash, review_status
         FROM need_evidence WHERE id = $1 FOR UPDATE`,
      [review.evidenceId]
    );
    const evidence = selected.rows[0];
    if (!evidence) {
      const error = new Error("need_evidence_not_found");
      error.code = "NEED_EVIDENCE_NOT_FOUND";
      throw error;
    }
    const previous = await client.query(
      `SELECT organization_id, evidence_id, reviewer, decision, note, source_content_hash
         FROM need_evidence_review_events WHERE request_id = $1 LIMIT 1`,
      [review.idempotencyKey]
    );
    if (previous.rows[0]) {
      const event = previous.rows[0];
      if (event.organization_id !== evidence.organization_id || event.evidence_id !== evidence.id
        || event.reviewer !== review.reviewer || event.decision !== review.decision
        || event.note !== review.note || event.source_content_hash !== evidence.content_hash) {
        const error = new Error("need_evidence_review_idempotency_key_reused");
        error.code = "NEED_EVIDENCE_REVIEW_IDEMPOTENCY_KEY_REUSED";
        throw error;
      }
      await client.query("COMMIT");
      return { evidenceId: evidence.id, decision: event.decision, reviewer: event.reviewer, replayed: true };
    }
    if (evidence.review_status !== "pending") {
      const error = new Error("need_evidence_already_reviewed");
      error.code = "NEED_EVIDENCE_ALREADY_REVIEWED";
      throw error;
    }
    await client.query(
      `UPDATE need_evidence
          SET review_status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
        WHERE id = $1 AND review_status = 'pending'`,
      [review.evidenceId, review.decision, review.reviewer, review.note]
    );
    await client.query(
      `INSERT INTO need_evidence_review_events
        (organization_id, evidence_id, reviewer, decision, note, source_content_hash, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [evidence.organization_id, evidence.id, review.reviewer, review.decision,
        review.note, evidence.content_hash, review.idempotencyKey]
    );
    await client.query("COMMIT");
    return { evidenceId: evidence.id, decision: review.decision, reviewer: review.reviewer, replayed: false };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export const needEvidenceReviewDecisions = Object.freeze([...DECISIONS]);
