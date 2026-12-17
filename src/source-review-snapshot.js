const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function getSourceReviewSnapshot(pool, opportunityId, snapshotId) {
  if (typeof opportunityId !== "string" || !opportunityId.trim() || opportunityId.length > 100) {
    throw new TypeError("A valid opportunity ID is required");
  }
  if (typeof snapshotId !== "string" || !UUID_PATTERN.test(snapshotId)) {
    throw new TypeError("A valid source snapshot ID is required");
  }

  const result = await pool.query(
    `SELECT snapshot.id, snapshot.opportunity_id, snapshot.content_hash,
            snapshot.source_url, snapshot.captured_at, snapshot.extraction_version,
            snapshot.extracted_content
       FROM opportunities opportunity
       JOIN opportunity_snapshots snapshot
         ON snapshot.opportunity_id = opportunity.id
      WHERE (opportunity.id::text = $1 OR opportunity.external_id = $1)
        AND snapshot.id = $2
      LIMIT 1`,
    [opportunityId.trim(), snapshotId]
  );
  const snapshot = result.rows[0];
  if (!snapshot) {
    const error = new Error("source_snapshot_not_found");
    error.code = "SOURCE_SNAPSHOT_NOT_FOUND";
    throw error;
  }
  return snapshot;
}
