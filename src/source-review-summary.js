export async function getSourceReviewSummary(pool) {
  const [totals, reasons, sourceHealth, verification] = await Promise.all([
    pool.query(
      `SELECT count(*)::int AS total_opportunities,
              count(*) FILTER (WHERE source_review_status = 'pending')::int AS pending_reviews,
              count(*) FILTER (WHERE source_review_status = 'reviewed')::int AS reviewed,
              count(*) FILTER (WHERE source_review_status = 'dismissed')::int AS dismissed,
              count(*) FILTER (WHERE verification_status = 'stale')::int AS stale_verifications,
              count(*) FILTER (WHERE source_health_status = 'blocked')::int AS blocked_sources,
              count(*) FILTER (WHERE source_health_status = 'unreachable')::int AS unreachable_sources,
              count(*) FILTER (WHERE source_health_status = 'unsupported_content')::int AS unsupported_sources,
              count(*) FILTER (
                WHERE source_review_status = 'pending'
                  AND (next_review_at IS NULL OR next_review_at <= now())
              )::int AS due_reviews,
              min(next_review_at) FILTER (WHERE source_review_status = 'pending') AS earliest_review_at,
              now() AS generated_at
         FROM opportunities`
    ),
    pool.query(
      `SELECT coalesce(source_review_reason, 'unspecified') AS reason,
              count(*)::int AS count
         FROM opportunities
        WHERE source_review_status = 'pending'
        GROUP BY source_review_reason
        ORDER BY count DESC, reason ASC`
    ),
    pool.query(
      `SELECT coalesce(source_health_status, 'unknown') AS status,
              count(*)::int AS count
         FROM opportunities
        GROUP BY source_health_status
        ORDER BY count DESC, status ASC`
    ),
    pool.query(
      `SELECT verification_status AS status, count(*)::int AS count
         FROM opportunities
        GROUP BY verification_status
        ORDER BY count DESC, status ASC`
    )
  ]);

  return {
    ...totals.rows[0],
    pending_by_reason: reasons.rows,
    source_health: sourceHealth.rows,
    verification: verification.rows
  };
}
