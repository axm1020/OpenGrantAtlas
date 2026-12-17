-- Human review workflow is separate from automated source reachability and factual verification.
ALTER TABLE opportunities
  ADD COLUMN source_review_status text NOT NULL DEFAULT 'not_required'
    CHECK (source_review_status IN ('not_required', 'pending', 'reviewed', 'dismissed')),
  ADD COLUMN source_review_reason text,
  ADD COLUMN source_reviewed_by text,
  ADD COLUMN source_reviewed_at timestamptz,
  ADD COLUMN source_review_notes text NOT NULL DEFAULT '',
  ADD CONSTRAINT opportunities_source_review_metadata_check CHECK (
    (source_review_status IN ('reviewed', 'dismissed')
      AND source_reviewed_by IS NOT NULL
      AND source_reviewed_at IS NOT NULL)
    OR
    (source_review_status IN ('not_required', 'pending')
      AND source_reviewed_by IS NULL
      AND source_reviewed_at IS NULL)
  );

CREATE INDEX opportunities_source_review_queue_idx
  ON opportunities (source_review_status, next_review_at, id)
  WHERE source_review_status = 'pending';

CREATE TABLE opportunity_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  source_snapshot_id uuid REFERENCES opportunity_snapshots(id) ON DELETE RESTRICT,
  reviewer text NOT NULL CHECK (length(trim(reviewer)) BETWEEN 1 AND 255),
  decision text NOT NULL CHECK (decision IN ('queued', 'reviewed', 'dismissed', 'reopened')),
  reason text,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_review_events_history_idx
  ON opportunity_review_events (opportunity_id, created_at DESC, id DESC);

CREATE FUNCTION reject_opportunity_review_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'opportunity_review_events_are_append_only';
END;
$$;

CREATE TRIGGER opportunity_review_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_review_event_mutation();

CREATE FUNCTION record_opportunity_review_queue_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  latest_snapshot_id uuid;
BEGIN
  IF NEW.source_review_status = 'pending'
     AND OLD.source_review_status IS DISTINCT FROM NEW.source_review_status THEN
    SELECT id INTO latest_snapshot_id
      FROM opportunity_snapshots
     WHERE opportunity_id = NEW.id
     ORDER BY captured_at DESC, id DESC
     LIMIT 1;

    INSERT INTO opportunity_review_events
      (opportunity_id, source_snapshot_id, reviewer, decision, reason, notes)
    VALUES
      (NEW.id, latest_snapshot_id, 'system', 'queued', NEW.source_review_reason, '');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER opportunities_review_queue_entry
  AFTER UPDATE OF source_review_status ON opportunities
  FOR EACH ROW EXECUTE FUNCTION record_opportunity_review_queue_entry();
