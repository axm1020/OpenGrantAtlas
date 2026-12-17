function boundedInteger(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export async function listSourceReviewHistory(pool, opportunityId, { limit = 50, offset = 0 } = {}) {
  if (typeof opportunityId !== "string" || !opportunityId.trim() || opportunityId.length > 100) {
    throw new TypeError("A valid opportunity ID is required");
  }
  const safeLimit = boundedInteger(limit, 50, 1, 100);
  const safeOffset = boundedInteger(offset, 0, 0, 1_000_000);
  const selected = await pool.query(
    `SELECT id FROM opportunities WHERE id::text = $1 OR external_id = $1 ORDER BY id ASC LIMIT 1`,
    [opportunityId.trim()]
  );
  const opportunity = selected.rows[0];
  if (!opportunity) {
    const error = new Error("opportunity_not_found");
    error.code = "OPPORTUNITY_NOT_FOUND";
    throw error;
  }
  const [events, total] = await Promise.all([
    pool.query(
      `SELECT event.id, event.source_snapshot_id, event.reviewer, event.decision,
              event.reason, event.notes, event.created_at,
              snapshot.source_url AS snapshot_source_url,
              snapshot.content_hash AS snapshot_content_hash,
              snapshot.captured_at AS snapshot_captured_at
         FROM opportunity_review_events event
         LEFT JOIN opportunity_snapshots snapshot
           ON snapshot.id = event.source_snapshot_id
        WHERE event.opportunity_id = $1
        ORDER BY event.created_at DESC, event.id DESC
        LIMIT $2 OFFSET $3`,
      [opportunity.id, safeLimit, safeOffset]
    ),
    pool.query(
      `SELECT count(*)::int AS count
         FROM opportunity_review_events
        WHERE opportunity_id = $1`,
      [opportunity.id]
    )
  ]);
  const count = total.rows[0]?.count ?? 0;
  return {
    data: events.rows,
    count,
    limit: safeLimit,
    offset: safeOffset,
    hasMore: safeOffset + events.rows.length < count
  };
}
