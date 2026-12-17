-- Align catalogue indexes with the supported PostgreSQL filter and sort paths.
-- These indexes avoid forcing large catalogue scans for applicant filtering and
-- stable pagination order as the opportunity corpus grows.

CREATE INDEX opportunities_applicant_types_gin_idx
  ON opportunities USING gin (applicant_types);

CREATE INDEX opportunities_deadline_asc_page_idx
  ON opportunities (deadline_at ASC NULLS LAST, updated_at DESC, id ASC);

CREATE INDEX opportunities_deadline_desc_page_idx
  ON opportunities (deadline_at DESC NULLS LAST, updated_at DESC, id ASC);

CREATE INDEX opportunities_updated_desc_page_idx
  ON opportunities (updated_at DESC, id ASC);

CREATE INDEX opportunities_name_asc_page_idx
  ON opportunities (lower(name) ASC, id ASC);
