-- Record safe source reachability checks separately from factual verification.
ALTER TABLE opportunities
  ADD COLUMN source_health_status text NOT NULL DEFAULT 'unknown'
    CHECK (source_health_status IN ('unknown', 'reachable', 'unreachable', 'blocked', 'unsupported_content')),
  ADD COLUMN last_source_check_at timestamptz,
  ADD COLUMN last_source_http_status integer
    CHECK (last_source_http_status IS NULL OR last_source_http_status BETWEEN 100 AND 599);

CREATE INDEX opportunities_due_source_check_idx
  ON opportunities(next_review_at, id)
  WHERE source_health_status IN ('unknown', 'unreachable', 'blocked');
