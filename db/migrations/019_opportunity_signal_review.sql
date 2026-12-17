-- Persist deterministic source-extracted funding signals separately from catalogue facts.
ALTER TABLE opportunity_snapshots
  ADD CONSTRAINT opportunity_snapshots_opportunity_id_id_key UNIQUE (opportunity_id, id);
CREATE TABLE opportunity_signal_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  source_snapshot_id uuid NOT NULL REFERENCES opportunity_snapshots(id) ON DELETE RESTRICT,
  field text NOT NULL CHECK (field IN (
    'deadline_date', 'funding_amount', 'programme_status_signal', 'applicant_eligibility_signal'
  )),
  candidate_value text NOT NULL CHECK (length(trim(candidate_value)) BETWEEN 1 AND 160),
  evidence_excerpt text NOT NULL CHECK (length(trim(evidence_excerpt)) BETWEEN 1 AND 500),
  extraction_method text NOT NULL CHECK (extraction_method = 'deterministic_heuristic'),
  extraction_version text NOT NULL CHECK (length(trim(extraction_version)) BETWEEN 1 AND 80),
  source_content_hash text NOT NULL CHECK (source_content_hash ~ '^[a-f0-9]{64}$'),
  source_text_sha256 text NOT NULL CHECK (source_text_sha256 ~ '^[a-f0-9]{64}$'),
  review_status text NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending', 'verified', 'disputed', 'rejected')),
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_snapshot_id, field, candidate_value),
  UNIQUE (opportunity_id, id),
  UNIQUE (opportunity_id, id, source_snapshot_id),
  FOREIGN KEY (opportunity_id, source_snapshot_id)
    REFERENCES opportunity_snapshots(opportunity_id, id) ON DELETE RESTRICT,
  CHECK (
    (review_status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL)
    OR
    (review_status IN ('verified', 'disputed', 'rejected')
      AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
      AND review_note IS NOT NULL AND length(trim(review_note)) BETWEEN 1 AND 2000)
  )
);
CREATE INDEX opportunity_signal_candidates_queue_idx
  ON opportunity_signal_candidates(created_at, id) WHERE review_status = 'pending';
CREATE INDEX opportunity_signal_candidates_opportunity_idx
  ON opportunity_signal_candidates(opportunity_id, field, created_at DESC);

CREATE TABLE opportunity_signal_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id uuid NOT NULL REFERENCES opportunity_signal_candidates(id) ON DELETE RESTRICT,
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  source_snapshot_id uuid NOT NULL REFERENCES opportunity_snapshots(id) ON DELETE RESTRICT,
  reviewer text NOT NULL CHECK (length(trim(reviewer)) BETWEEN 1 AND 255),
  decision text NOT NULL CHECK (decision IN ('verified', 'disputed', 'rejected')),
  normalized_value jsonb,
  note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64} timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (decision = 'verified' AND normalized_value IS NOT NULL AND jsonb_typeof(normalized_value) = 'object')
    OR (decision IN ('disputed', 'rejected') AND normalized_value IS NULL)
  )
);
CREATE INDEX opportunity_signal_review_history_idx
  ON opportunity_signal_review_events(candidate_id, created_at DESC, id DESC);

CREATE TABLE opportunity_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL UNIQUE REFERENCES opportunity_signal_candidates(id) ON DELETE RESTRICT,
  source_snapshot_id uuid NOT NULL REFERENCES opportunity_snapshots(id) ON DELETE RESTRICT,
  field text NOT NULL CHECK (field IN (
    'deadline_date', 'funding_amount', 'programme_status_signal', 'applicant_eligibility_signal'
  )),
  normalized_value jsonb NOT NULL CHECK (jsonb_typeof(normalized_value) = 'object'),
  source_content_hash text NOT NULL CHECK (source_content_hash ~ '^[a-f0-9]{64} CHECK (length(trim(verified_by)) BETWEEN 1 AND 255),
  verified_at timestamptz NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (opportunity_id, candidate_id, source_snapshot_id)
    REFERENCES opportunity_signal_candidates(opportunity_id, id, source_snapshot_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX opportunity_signals_one_current_field_idx
  ON opportunity_signals(opportunity_id, field) WHERE is_current;
CREATE INDEX opportunity_signals_current_lookup_idx
  ON opportunity_signals(opportunity_id, field, verified_at DESC) WHERE is_current;

CREATE FUNCTION guard_opportunity_signal_candidate_insert() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  source_snapshot opportunity_snapshots%ROWTYPE;
BEGIN
  SELECT * INTO source_snapshot
    FROM opportunity_snapshots
   WHERE id = NEW.source_snapshot_id AND opportunity_id = NEW.opportunity_id;
  IF NOT FOUND OR NEW.source_content_hash <> source_snapshot.content_hash
     OR NEW.source_text_sha256 <> source_snapshot.extracted_content->''candidateExtraction''->>''sourceTextSha256''
     OR NEW.extraction_version <> source_snapshot.extracted_content->''candidateExtraction''->>''schemaVersion'' THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_snapshot_mismatch'' USING ERRCODE = ''23514'';
  END IF;
  IF jsonb_typeof(source_snapshot.extracted_content->''candidateExtraction''->''candidates'') <> ''array''
     OR NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(source_snapshot.extracted_content->''candidateExtraction''->''candidates'') item
        WHERE item->>''field'' = NEW.field
          AND item->>''candidateValue'' = NEW.candidate_value
          AND item->>''evidenceExcerpt'' = NEW.evidence_excerpt
          AND item->>''extractionMethod'' = NEW.extraction_method
     ) THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_not_in_snapshot'' USING ERRCODE = ''23514'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_candidate_snapshot_guard
  BEFORE INSERT ON opportunity_signal_candidates
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_candidate_insert();

CREATE FUNCTION guard_opportunity_signal_review_event_insert() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  review_request_id uuid;
  review_actor text;
  review_fingerprint text;
  candidate opportunity_signal_candidates%ROWTYPE;
BEGIN
  review_request_id := nullif(current_setting(''app.opportunity_signal_review_request_id'', true), '''')::uuid;
  review_actor := nullif(current_setting(''app.opportunity_signal_review_actor'', true), '''');
  review_fingerprint := nullif(current_setting(''app.opportunity_signal_review_fingerprint'', true), '''');
  IF review_request_id IS NULL OR review_actor IS NULL OR review_fingerprint IS NULL
     OR review_request_id <> NEW.idempotency_key OR review_actor <> NEW.reviewer
     OR review_fingerprint <> NEW.request_fingerprint THEN
    RAISE EXCEPTION ''opportunity_signal_review_context_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT * INTO candidate FROM opportunity_signal_candidates WHERE id = NEW.candidate_id FOR UPDATE;
  IF NOT FOUND OR candidate.opportunity_id <> NEW.opportunity_id
     OR candidate.source_snapshot_id <> NEW.source_snapshot_id
     OR candidate.review_status <> ''pending'' THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_not_pending'' USING ERRCODE = ''55000'';
  END IF;
  IF (NEW.decision = ''verified'' AND NEW.normalized_value IS NULL)
     OR (NEW.decision <> ''verified'' AND NEW.normalized_value IS NOT NULL) THEN
    RAISE EXCEPTION ''opportunity_signal_normalized_value_mismatch'' USING ERRCODE = ''23514'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_review_event_guard
  BEFORE INSERT ON opportunity_signal_review_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_review_event_insert();

CREATE FUNCTION guard_opportunity_signal_insert() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  candidate opportunity_signal_candidates%ROWTYPE;
  review_event opportunity_signal_review_events%ROWTYPE;
  source_snapshot opportunity_snapshots%ROWTYPE;
BEGIN
  SELECT * INTO candidate FROM opportunity_signal_candidates WHERE id = NEW.candidate_id;
  SELECT * INTO review_event FROM opportunity_signal_review_events
   WHERE candidate_id = NEW.candidate_id AND decision = ''verified''
   ORDER BY created_at DESC, id DESC LIMIT 1;
  SELECT * INTO source_snapshot FROM opportunity_snapshots
   WHERE id = NEW.source_snapshot_id AND opportunity_id = NEW.opportunity_id;
  IF NOT FOUND OR candidate.id IS NULL OR candidate.review_status <> ''verified''
     OR review_event.id IS NULL OR review_event.normalized_value <> NEW.normalized_value
     OR review_event.reviewer <> NEW.verified_by
     OR candidate.opportunity_id <> NEW.opportunity_id
     OR candidate.source_snapshot_id <> NEW.source_snapshot_id
     OR candidate.field <> NEW.field
     OR candidate.source_content_hash <> NEW.source_content_hash
     OR source_snapshot.content_hash <> NEW.source_content_hash
     OR source_snapshot.source_url <> NEW.source_url
     OR source_snapshot.captured_at <> NEW.source_captured_at THEN
    RAISE EXCEPTION ''opportunity_signal_requires_verified_candidate_and_snapshot'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_verified_insert_guard
  BEFORE INSERT ON opportunity_signals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_insert();

CREATE FUNCTION reject_opportunity_signal_review_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_signal_review_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_signal_review_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_signal_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_signal_review_event_mutation();

CREATE FUNCTION guard_opportunity_signal_candidate_review() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  review_request_id uuid;
  review_actor text;
BEGIN
  IF OLD.review_status <> ''pending'' OR NEW.review_status NOT IN (''verified'', ''disputed'', ''rejected'') THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_review_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.id <> OLD.id OR NEW.opportunity_id <> OLD.opportunity_id
     OR NEW.source_snapshot_id <> OLD.source_snapshot_id OR NEW.field <> OLD.field
     OR NEW.candidate_value <> OLD.candidate_value OR NEW.evidence_excerpt <> OLD.evidence_excerpt
     OR NEW.extraction_method <> OLD.extraction_method OR NEW.extraction_version <> OLD.extraction_version
     OR NEW.source_content_hash <> OLD.source_content_hash
     OR NEW.source_text_sha256 <> OLD.source_text_sha256 OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_source_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
     OR NEW.review_note IS NULL OR length(trim(NEW.review_note)) = 0 THEN
    RAISE EXCEPTION ''opportunity_signal_review_rationale_required'' USING ERRCODE = ''23514'';
  END IF;
  review_request_id := nullif(current_setting(''app.opportunity_signal_review_request_id'', true), '''')::uuid;
  review_actor := nullif(current_setting(''app.opportunity_signal_review_actor'', true), '''');
  IF review_request_id IS NULL OR review_actor IS NULL OR review_actor <> NEW.reviewed_by
     OR NOT EXISTS (
       SELECT 1 FROM opportunity_signal_review_events e
        WHERE e.idempotency_key = review_request_id
          AND e.candidate_id = NEW.id
          AND e.opportunity_id = NEW.opportunity_id
          AND e.source_snapshot_id = NEW.source_snapshot_id
          AND e.reviewer = review_actor
          AND e.decision = NEW.review_status
     ) THEN
    RAISE EXCEPTION ''opportunity_signal_review_context_required'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_candidate_review_guard
  BEFORE UPDATE ON opportunity_signal_candidates
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_candidate_review();

CREATE FUNCTION guard_opportunity_signal_projection_update() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF OLD.id <> NEW.id OR OLD.opportunity_id <> NEW.opportunity_id
     OR OLD.candidate_id <> NEW.candidate_id OR OLD.source_snapshot_id <> NEW.source_snapshot_id
     OR OLD.field <> NEW.field OR OLD.normalized_value <> NEW.normalized_value
     OR OLD.source_content_hash <> NEW.source_content_hash
     OR OLD.source_url <> NEW.source_url OR OLD.source_captured_at <> NEW.source_captured_at
     OR OLD.verified_by <> NEW.verified_by OR OLD.verified_at <> NEW.verified_at
     OR OLD.created_at <> NEW.created_at
     OR (OLD.is_current = false AND NEW.is_current = true) THEN
    RAISE EXCEPTION ''opportunity_signals_are_immutable_except_current_state'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_projection_guard
  BEFORE UPDATE ON opportunity_signals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_projection_update();

ALTER TABLE opportunity_signal_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_candidates FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_signal_candidates_curator_read ON opportunity_signal_candidates
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_monitor_insert ON opportunity_signal_candidates
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_curator_update ON opportunity_signal_candidates
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signal_review_events_curator_read ON opportunity_signal_review_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signal_review_events_curator_insert ON opportunity_signal_review_events
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signals_verified_public_read ON opportunity_signals
  FOR SELECT USING (
    (is_current AND pg_has_role(current_user, 'opengrant_runtime', 'member'))
    OR pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
CREATE POLICY opportunity_signals_curator_insert ON opportunity_signals
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signals_privileged_update ON opportunity_signals
  FOR UPDATE USING (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  )
  WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
),
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  source_captured_at timestamptz NOT NULL,
  verified_by text NOT NULL CHECK (length(trim(verified_by)) BETWEEN 1 AND 255),
  verified_at timestamptz NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX opportunity_signals_one_current_field_idx
  ON opportunity_signals(opportunity_id, field) WHERE is_current;
CREATE INDEX opportunity_signals_current_lookup_idx
  ON opportunity_signals(opportunity_id, field, verified_at DESC) WHERE is_current;

CREATE FUNCTION reject_opportunity_signal_review_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_signal_review_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_signal_review_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_signal_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_signal_review_event_mutation();

CREATE FUNCTION guard_opportunity_signal_candidate_review() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  review_request_id uuid;
  review_actor text;
BEGIN
  IF OLD.review_status <> ''pending'' OR NEW.review_status NOT IN (''verified'', ''disputed'', ''rejected'') THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_review_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.id <> OLD.id OR NEW.opportunity_id <> OLD.opportunity_id
     OR NEW.source_snapshot_id <> OLD.source_snapshot_id OR NEW.field <> OLD.field
     OR NEW.candidate_value <> OLD.candidate_value OR NEW.evidence_excerpt <> OLD.evidence_excerpt
     OR NEW.extraction_method <> OLD.extraction_method OR NEW.extraction_version <> OLD.extraction_version
     OR NEW.source_content_hash <> OLD.source_content_hash
     OR NEW.source_text_sha256 <> OLD.source_text_sha256 OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_source_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
     OR NEW.review_note IS NULL OR length(trim(NEW.review_note)) = 0 THEN
    RAISE EXCEPTION ''opportunity_signal_review_rationale_required'' USING ERRCODE = ''23514'';
  END IF;
  review_request_id := nullif(current_setting(''app.opportunity_signal_review_request_id'', true), '''')::uuid;
  review_actor := nullif(current_setting(''app.opportunity_signal_review_actor'', true), '''');
  IF review_request_id IS NULL OR review_actor IS NULL OR review_actor <> NEW.reviewed_by
     OR NOT EXISTS (
       SELECT 1 FROM opportunity_signal_review_events e
        WHERE e.idempotency_key = review_request_id
          AND e.candidate_id = NEW.id
          AND e.opportunity_id = NEW.opportunity_id
          AND e.source_snapshot_id = NEW.source_snapshot_id
          AND e.reviewer = review_actor
          AND e.decision = NEW.review_status
     ) THEN
    RAISE EXCEPTION ''opportunity_signal_review_context_required'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_candidate_review_guard
  BEFORE UPDATE ON opportunity_signal_candidates
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_candidate_review();

CREATE FUNCTION guard_opportunity_signal_projection_update() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF OLD.id <> NEW.id OR OLD.opportunity_id <> NEW.opportunity_id
     OR OLD.candidate_id <> NEW.candidate_id OR OLD.source_snapshot_id <> NEW.source_snapshot_id
     OR OLD.field <> NEW.field OR OLD.normalized_value <> NEW.normalized_value
     OR OLD.source_content_hash <> NEW.source_content_hash
     OR OLD.verified_by <> NEW.verified_by OR OLD.verified_at <> NEW.verified_at
     OR OLD.created_at <> NEW.created_at
     OR (OLD.is_current = false AND NEW.is_current = true) THEN
    RAISE EXCEPTION ''opportunity_signals_are_immutable_except_current_state'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_projection_guard
  BEFORE UPDATE ON opportunity_signals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_projection_update();

ALTER TABLE opportunity_signal_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_candidates FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_signal_candidates_curator_read ON opportunity_signal_candidates
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_monitor_insert ON opportunity_signal_candidates
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_curator_update ON opportunity_signal_candidates
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signal_review_events_curator_read ON opportunity_signal_review_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signal_review_events_curator_insert ON opportunity_signal_review_events
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signals_verified_public_read ON opportunity_signals
  FOR SELECT USING (
    (is_current AND pg_has_role(current_user, 'opengrant_runtime', 'member'))
    OR pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
CREATE POLICY opportunity_signals_curator_insert ON opportunity_signals
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signals_privileged_update ON opportunity_signals
  FOR UPDATE USING (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  )
  WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
),
  FOREIGN KEY (opportunity_id, candidate_id, source_snapshot_id)
    REFERENCES opportunity_signal_candidates(opportunity_id, id, source_snapshot_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (decision = 'verified' AND normalized_value IS NOT NULL AND jsonb_typeof(normalized_value) = 'object')
    OR (decision IN ('disputed', 'rejected') AND normalized_value IS NULL)
  )
);
CREATE INDEX opportunity_signal_review_history_idx
  ON opportunity_signal_review_events(candidate_id, created_at DESC, id DESC);

CREATE TABLE opportunity_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL UNIQUE REFERENCES opportunity_signal_candidates(id) ON DELETE RESTRICT,
  source_snapshot_id uuid NOT NULL REFERENCES opportunity_snapshots(id) ON DELETE RESTRICT,
  field text NOT NULL CHECK (field IN (
    'deadline_date', 'funding_amount', 'programme_status_signal', 'applicant_eligibility_signal'
  )),
  normalized_value jsonb NOT NULL CHECK (jsonb_typeof(normalized_value) = 'object'),
  source_content_hash text NOT NULL CHECK (source_content_hash ~ '^[a-f0-9]{64} CHECK (length(trim(verified_by)) BETWEEN 1 AND 255),
  verified_at timestamptz NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX opportunity_signals_one_current_field_idx
  ON opportunity_signals(opportunity_id, field) WHERE is_current;
CREATE INDEX opportunity_signals_current_lookup_idx
  ON opportunity_signals(opportunity_id, field, verified_at DESC) WHERE is_current;

CREATE FUNCTION reject_opportunity_signal_review_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_signal_review_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_signal_review_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_signal_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_signal_review_event_mutation();

CREATE FUNCTION guard_opportunity_signal_candidate_review() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  review_request_id uuid;
  review_actor text;
BEGIN
  IF OLD.review_status <> ''pending'' OR NEW.review_status NOT IN (''verified'', ''disputed'', ''rejected'') THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_review_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.id <> OLD.id OR NEW.opportunity_id <> OLD.opportunity_id
     OR NEW.source_snapshot_id <> OLD.source_snapshot_id OR NEW.field <> OLD.field
     OR NEW.candidate_value <> OLD.candidate_value OR NEW.evidence_excerpt <> OLD.evidence_excerpt
     OR NEW.extraction_method <> OLD.extraction_method OR NEW.extraction_version <> OLD.extraction_version
     OR NEW.source_content_hash <> OLD.source_content_hash
     OR NEW.source_text_sha256 <> OLD.source_text_sha256 OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_source_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
     OR NEW.review_note IS NULL OR length(trim(NEW.review_note)) = 0 THEN
    RAISE EXCEPTION ''opportunity_signal_review_rationale_required'' USING ERRCODE = ''23514'';
  END IF;
  review_request_id := nullif(current_setting(''app.opportunity_signal_review_request_id'', true), '''')::uuid;
  review_actor := nullif(current_setting(''app.opportunity_signal_review_actor'', true), '''');
  IF review_request_id IS NULL OR review_actor IS NULL OR review_actor <> NEW.reviewed_by
     OR NOT EXISTS (
       SELECT 1 FROM opportunity_signal_review_events e
        WHERE e.idempotency_key = review_request_id
          AND e.candidate_id = NEW.id
          AND e.opportunity_id = NEW.opportunity_id
          AND e.source_snapshot_id = NEW.source_snapshot_id
          AND e.reviewer = review_actor
          AND e.decision = NEW.review_status
     ) THEN
    RAISE EXCEPTION ''opportunity_signal_review_context_required'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_candidate_review_guard
  BEFORE UPDATE ON opportunity_signal_candidates
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_candidate_review();

CREATE FUNCTION guard_opportunity_signal_projection_update() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF OLD.id <> NEW.id OR OLD.opportunity_id <> NEW.opportunity_id
     OR OLD.candidate_id <> NEW.candidate_id OR OLD.source_snapshot_id <> NEW.source_snapshot_id
     OR OLD.field <> NEW.field OR OLD.normalized_value <> NEW.normalized_value
     OR OLD.source_content_hash <> NEW.source_content_hash
     OR OLD.source_url <> NEW.source_url OR OLD.source_captured_at <> NEW.source_captured_at
     OR OLD.verified_by <> NEW.verified_by OR OLD.verified_at <> NEW.verified_at
     OR OLD.created_at <> NEW.created_at
     OR (OLD.is_current = false AND NEW.is_current = true) THEN
    RAISE EXCEPTION ''opportunity_signals_are_immutable_except_current_state'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_projection_guard
  BEFORE UPDATE ON opportunity_signals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_projection_update();

ALTER TABLE opportunity_signal_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_candidates FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_signal_candidates_curator_read ON opportunity_signal_candidates
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_monitor_insert ON opportunity_signal_candidates
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_curator_update ON opportunity_signal_candidates
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signal_review_events_curator_read ON opportunity_signal_review_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signal_review_events_curator_insert ON opportunity_signal_review_events
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signals_verified_public_read ON opportunity_signals
  FOR SELECT USING (
    (is_current AND pg_has_role(current_user, 'opengrant_runtime', 'member'))
    OR pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
CREATE POLICY opportunity_signals_curator_insert ON opportunity_signals
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signals_privileged_update ON opportunity_signals
  FOR UPDATE USING (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  )
  WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
),
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  source_captured_at timestamptz NOT NULL,
  verified_by text NOT NULL CHECK (length(trim(verified_by)) BETWEEN 1 AND 255),
  verified_at timestamptz NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX opportunity_signals_one_current_field_idx
  ON opportunity_signals(opportunity_id, field) WHERE is_current;
CREATE INDEX opportunity_signals_current_lookup_idx
  ON opportunity_signals(opportunity_id, field, verified_at DESC) WHERE is_current;

CREATE FUNCTION reject_opportunity_signal_review_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  RAISE EXCEPTION ''opportunity_signal_review_events_are_append_only'' USING ERRCODE = ''55000'';
END;
';
CREATE TRIGGER opportunity_signal_review_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_signal_review_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_signal_review_event_mutation();

CREATE FUNCTION guard_opportunity_signal_candidate_review() RETURNS trigger
LANGUAGE plpgsql AS '
DECLARE
  review_request_id uuid;
  review_actor text;
BEGIN
  IF OLD.review_status <> ''pending'' OR NEW.review_status NOT IN (''verified'', ''disputed'', ''rejected'') THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_review_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.id <> OLD.id OR NEW.opportunity_id <> OLD.opportunity_id
     OR NEW.source_snapshot_id <> OLD.source_snapshot_id OR NEW.field <> OLD.field
     OR NEW.candidate_value <> OLD.candidate_value OR NEW.evidence_excerpt <> OLD.evidence_excerpt
     OR NEW.extraction_method <> OLD.extraction_method OR NEW.extraction_version <> OLD.extraction_version
     OR NEW.source_content_hash <> OLD.source_content_hash
     OR NEW.source_text_sha256 <> OLD.source_text_sha256 OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION ''opportunity_signal_candidate_source_is_immutable'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
     OR NEW.review_note IS NULL OR length(trim(NEW.review_note)) = 0 THEN
    RAISE EXCEPTION ''opportunity_signal_review_rationale_required'' USING ERRCODE = ''23514'';
  END IF;
  review_request_id := nullif(current_setting(''app.opportunity_signal_review_request_id'', true), '''')::uuid;
  review_actor := nullif(current_setting(''app.opportunity_signal_review_actor'', true), '''');
  IF review_request_id IS NULL OR review_actor IS NULL OR review_actor <> NEW.reviewed_by
     OR NOT EXISTS (
       SELECT 1 FROM opportunity_signal_review_events e
        WHERE e.idempotency_key = review_request_id
          AND e.candidate_id = NEW.id
          AND e.opportunity_id = NEW.opportunity_id
          AND e.source_snapshot_id = NEW.source_snapshot_id
          AND e.reviewer = review_actor
          AND e.decision = NEW.review_status
     ) THEN
    RAISE EXCEPTION ''opportunity_signal_review_context_required'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_candidate_review_guard
  BEFORE UPDATE ON opportunity_signal_candidates
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_candidate_review();

CREATE FUNCTION guard_opportunity_signal_projection_update() RETURNS trigger
LANGUAGE plpgsql AS '
BEGIN
  IF OLD.id <> NEW.id OR OLD.opportunity_id <> NEW.opportunity_id
     OR OLD.candidate_id <> NEW.candidate_id OR OLD.source_snapshot_id <> NEW.source_snapshot_id
     OR OLD.field <> NEW.field OR OLD.normalized_value <> NEW.normalized_value
     OR OLD.source_content_hash <> NEW.source_content_hash
     OR OLD.verified_by <> NEW.verified_by OR OLD.verified_at <> NEW.verified_at
     OR OLD.created_at <> NEW.created_at
     OR (OLD.is_current = false AND NEW.is_current = true) THEN
    RAISE EXCEPTION ''opportunity_signals_are_immutable_except_current_state'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_signal_projection_guard
  BEFORE UPDATE ON opportunity_signals
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_signal_projection_update();

ALTER TABLE opportunity_signal_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_candidates FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signal_review_events FORCE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opportunity_signals FORCE ROW LEVEL SECURITY;

CREATE POLICY opportunity_signal_candidates_curator_read ON opportunity_signal_candidates
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_monitor_insert ON opportunity_signal_candidates
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_maintenance', 'member'));
CREATE POLICY opportunity_signal_candidates_curator_update ON opportunity_signal_candidates
  FOR UPDATE USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'))
  WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signal_review_events_curator_read ON opportunity_signal_review_events
  FOR SELECT USING (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signal_review_events_curator_insert ON opportunity_signal_review_events
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));

CREATE POLICY opportunity_signals_verified_public_read ON opportunity_signals
  FOR SELECT USING (
    (is_current AND pg_has_role(current_user, 'opengrant_runtime', 'member'))
    OR pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
CREATE POLICY opportunity_signals_curator_insert ON opportunity_signals
  FOR INSERT WITH CHECK (pg_has_role(current_user, 'opengrant_reviewer', 'member'));
CREATE POLICY opportunity_signals_privileged_update ON opportunity_signals
  FOR UPDATE USING (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  )
  WITH CHECK (
    pg_has_role(current_user, 'opengrant_reviewer', 'member')
    OR pg_has_role(current_user, 'opengrant_maintenance', 'member')
  );
