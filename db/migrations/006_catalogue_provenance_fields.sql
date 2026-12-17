-- Preserve curator notes and original source status without claiming verification.
ALTER TABLE opportunities
  ADD COLUMN source_note text NOT NULL DEFAULT '',
  ADD COLUMN source_last_checked date,
  ADD COLUMN source_status_label text;

CREATE INDEX opportunities_external_id_idx
  ON opportunities(external_id)
  WHERE external_id IS NOT NULL;
