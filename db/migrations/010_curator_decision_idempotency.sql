-- Idempotency for curator decision submissions prevents duplicate audit events on client retries.
ALTER TABLE opportunity_review_events
  ADD COLUMN request_id uuid;

CREATE UNIQUE INDEX opportunity_review_events_request_id_uidx
  ON opportunity_review_events (request_id)
  WHERE request_id IS NOT NULL;
