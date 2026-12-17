-- Preserve the exact catalogue state used for each match execution.

ALTER TABLE match_runs
  ADD COLUMN catalogue_fingerprint text
  CHECK (catalogue_fingerprint IS NULL OR catalogue_fingerprint ~ '^[a-f0-9]{64}$');
