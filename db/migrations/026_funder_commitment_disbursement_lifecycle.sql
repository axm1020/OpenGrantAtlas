-- Funder engagement, binding commitment, and disbursement evidence ledger.
-- Interest, indicative terms, accepted commitments, executed agreements, and cash movement
-- are separate states. This migration records evidence; it never moves money.

CREATE TABLE opportunity_funder_engagements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_owner_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  funder_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL,
  candidate_version integer NOT NULL CHECK (candidate_version > 0),
  candidate_snapshot_sha256 text NOT NULL CHECK (candidate_snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  FOREIGN KEY (candidate_owner_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256)
    REFERENCES funding_program_concept_revisions(organization_id, concept_id, version, snapshot_sha256)
    ON DELETE RESTRICT,
  UNIQUE (candidate_owner_organization_id, candidate_id, candidate_version, funder_organization_id),
  CHECK (candidate_owner_organization_id <> funder_organization_id)
);

CREATE INDEX opportunity_funder_engagements_owner_idx
  ON opportunity_funder_engagements(candidate_owner_organization_id, created_at DESC);
CREATE INDEX opportunity_funder_engagements_funder_idx
  ON opportunity_funder_engagements(funder_organization_id, created_at DESC);

CREATE TABLE opportunity_funder_engagement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engagement_id uuid NOT NULL REFERENCES opportunity_funder_engagements(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN (
    'interest_declared','interest_withdrawn','due_diligence_requested',
    'due_diligence_submitted','indicative_terms_issued','closed'
  )),
  note text CHECK (note IS NULL OR length(trim(note)) BETWEEN 3 AND 2000),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 12000
  ),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunity_funder_engagement_events_latest_idx
  ON opportunity_funder_engagement_events(engagement_id, created_at DESC, id DESC);

CREATE TABLE opportunity_funding_commitments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engagement_id uuid NOT NULL REFERENCES opportunity_funder_engagements(id) ON DELETE RESTRICT,
  proposed_by_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  terms_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(terms_snapshot) = 'object' AND octet_length(terms_snapshot::text) <= 20000
  ),
  commitment_reference text CHECK (commitment_reference IS NULL OR length(trim(commitment_reference)) BETWEEN 1 AND 160),
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid
);

CREATE INDEX opportunity_funding_commitments_engagement_idx
  ON opportunity_funding_commitments(engagement_id, created_at DESC);

CREATE TABLE opportunity_funding_commitment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id uuid NOT NULL REFERENCES opportunity_funding_commitments(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('accepted','agreement_confirmed','cancelled')),
  agreement_reference text CHECK (agreement_reference IS NULL OR length(trim(agreement_reference)) BETWEEN 1 AND 160),
  agreement_url text CHECK (agreement_url IS NULL OR agreement_url ~ '^https://'),
  agreement_sha256 text CHECK (agreement_sha256 IS NULL OR agreement_sha256 ~ '^[a-f0-9]{64}$'),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((agreement_url IS NULL) = (agreement_sha256 IS NULL))
);

CREATE INDEX opportunity_funding_commitment_events_latest_idx
  ON opportunity_funding_commitment_events(commitment_id, created_at DESC, id DESC);

CREATE TABLE opportunity_funding_disbursements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commitment_id uuid NOT NULL REFERENCES opportunity_funding_commitments(id) ON DELETE RESTRICT,
  installment_number integer NOT NULL CHECK (installment_number > 0),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  scheduled_date date NOT NULL,
  created_by_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  created_by text NOT NULL CHECK (length(trim(created_by)) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  UNIQUE (commitment_id, installment_number)
);

CREATE INDEX opportunity_funding_disbursements_commitment_idx
  ON opportunity_funding_disbursements(commitment_id, installment_number);

CREATE TABLE opportunity_funding_disbursement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disbursement_id uuid NOT NULL REFERENCES opportunity_funding_disbursements(id) ON DELETE RESTRICT,
  actor_organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_principal_id text NOT NULL CHECK (length(trim(actor_principal_id)) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (action IN ('paid','reversed','cancelled')),
  paid_at timestamptz,
  transfer_reference text CHECK (transfer_reference IS NULL OR length(trim(transfer_reference)) BETWEEN 1 AND 200),
  evidence_url text CHECK (evidence_url IS NULL OR evidence_url ~ '^https://'),
  evidence_sha256 text CHECK (evidence_sha256 IS NULL OR evidence_sha256 ~ '^[a-f0-9]{64}$'),
  reason text CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 2000),
  idempotency_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[a-f0-9]{64}$'),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((evidence_url IS NULL) = (evidence_sha256 IS NULL)),
  CHECK (action <> 'paid' OR (paid_at IS NOT NULL AND transfer_reference IS NOT NULL
    AND evidence_url IS NOT NULL AND evidence_sha256 IS NOT NULL))
);

CREATE INDEX opportunity_funding_disbursement_events_latest_idx
  ON opportunity_funding_disbursement_events(disbursement_id, created_at DESC, id DESC);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'opportunity_funder_engagements','opportunity_funder_engagement_events',
    'opportunity_funding_commitments','opportunity_funding_commitment_events',
    'opportunity_funding_disbursements','opportunity_funding_disbursement_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;
END
$$;

CREATE POLICY opportunity_funder_engagement_party_read ON opportunity_funder_engagements
  FOR SELECT USING (
    (candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      OR funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND m.principal_id = current_setting('app.principal_id', true))
  );
CREATE POLICY opportunity_funder_engagement_funder_insert ON opportunity_funder_engagements
  FOR INSERT WITH CHECK (
    funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = funder_organization_id
        AND m.principal_id = created_by AND m.role IN ('owner','admin'))
  );
CREATE POLICY opportunity_funder_engagement_event_party_read ON opportunity_funder_engagement_events
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_funder_engagements e
      WHERE e.id = engagement_id
        AND (e.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR e.funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  );
CREATE POLICY opportunity_funder_engagement_event_party_insert ON opportunity_funder_engagement_events
  FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id AND m.role IN ('owner','admin'))
    AND EXISTS (SELECT 1 FROM opportunity_funder_engagements e
      WHERE e.id = engagement_id
        AND actor_organization_id IN (e.candidate_owner_organization_id, e.funder_organization_id))
  );

CREATE POLICY opportunity_funding_commitment_party_read ON opportunity_funding_commitments
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_funder_engagements e
      WHERE e.id = engagement_id
        AND (e.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR e.funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  );
CREATE POLICY opportunity_funding_commitment_funder_insert ON opportunity_funding_commitments
  FOR INSERT WITH CHECK (
    proposed_by_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = proposed_by_organization_id
        AND m.principal_id = created_by AND m.role IN ('owner','admin'))
  );
CREATE POLICY opportunity_funding_commitment_event_party_read ON opportunity_funding_commitment_events
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_funding_commitments c
      JOIN opportunity_funder_engagements e ON e.id = c.engagement_id
      WHERE c.id = commitment_id
        AND (e.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR e.funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  );
CREATE POLICY opportunity_funding_commitment_event_party_insert ON opportunity_funding_commitment_events
  FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id AND m.role IN ('owner','admin'))
    AND EXISTS (SELECT 1 FROM opportunity_funding_commitments c
      JOIN opportunity_funder_engagements e ON e.id = c.engagement_id
      WHERE c.id = commitment_id
        AND actor_organization_id IN (e.candidate_owner_organization_id, e.funder_organization_id))
  );

CREATE POLICY opportunity_funding_disbursement_party_read ON opportunity_funding_disbursements
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_funding_commitments c
      JOIN opportunity_funder_engagements e ON e.id = c.engagement_id
      WHERE c.id = commitment_id
        AND (e.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR e.funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  );
CREATE POLICY opportunity_funding_disbursement_funder_insert ON opportunity_funding_disbursements
  FOR INSERT WITH CHECK (
    created_by_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND created_by = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = created_by_organization_id
        AND m.principal_id = created_by AND m.role IN ('owner','admin'))
  );
CREATE POLICY opportunity_funding_disbursement_event_party_read ON opportunity_funding_disbursement_events
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM opportunity_funding_disbursements d
      JOIN opportunity_funding_commitments c ON c.id = d.commitment_id
      JOIN opportunity_funder_engagements e ON e.id = c.engagement_id
      WHERE d.id = disbursement_id
        AND (e.candidate_owner_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          OR e.funder_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid))
  );
CREATE POLICY opportunity_funding_disbursement_event_party_insert ON opportunity_funding_disbursement_events
  FOR INSERT WITH CHECK (
    actor_organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND actor_principal_id = current_setting('app.principal_id', true)
    AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = actor_organization_id
        AND m.principal_id = actor_principal_id AND m.role IN ('owner','admin'))
    AND EXISTS (SELECT 1 FROM opportunity_funding_disbursements d
      JOIN opportunity_funding_commitments c ON c.id = d.commitment_id
      JOIN opportunity_funder_engagements e ON e.id = c.engagement_id
      WHERE d.id = disbursement_id
        AND actor_organization_id IN (e.candidate_owner_organization_id, e.funder_organization_id))
  );

CREATE FUNCTION guard_opportunity_funder_engagement_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  candidate funding_program_concepts%ROWTYPE;
  revision funding_program_concept_revisions%ROWTYPE;
  total_originators integer;
  approved_originators integer;
  source_access_valid boolean;
BEGIN
  SELECT * INTO candidate FROM funding_program_concepts
   WHERE organization_id = NEW.candidate_owner_organization_id AND id = NEW.candidate_id;
  SELECT * INTO revision FROM funding_program_concept_revisions
   WHERE organization_id = NEW.candidate_owner_organization_id
     AND concept_id = NEW.candidate_id AND version = NEW.candidate_version;
  SELECT count(*)::int,
         count(*) FILTER (WHERE latest.action = ''approved'')::int
    INTO total_originators, approved_originators
    FROM funding_program_concept_originators originator
    LEFT JOIN LATERAL (
      SELECT action FROM funding_program_concept_approval_events
       WHERE candidate_owner_organization_id = NEW.candidate_owner_organization_id
         AND concept_id = NEW.candidate_id AND version = NEW.candidate_version
         AND organization_id = originator.originator_organization_id
       ORDER BY created_at DESC, id DESC LIMIT 1
    ) latest ON true
   WHERE originator.candidate_owner_organization_id = NEW.candidate_owner_organization_id
     AND originator.concept_id = NEW.candidate_id;
  SELECT EXISTS (
    SELECT 1 FROM funding_program_concept_revisions r
     WHERE r.organization_id = NEW.candidate_owner_organization_id
       AND r.concept_id = NEW.candidate_id AND r.version = NEW.candidate_version
  ) AND NOT EXISTS (
    SELECT 1
      FROM funding_program_concept_revisions r
      CROSS JOIN LATERAL unnest(r.source_need_ids) AS source_need(source_need_id)
      LEFT JOIN unfunded_needs n ON n.id = source_need.source_need_id
     WHERE r.organization_id = NEW.candidate_owner_organization_id
       AND r.concept_id = NEW.candidate_id AND r.version = NEW.candidate_version
       AND (
         n.id IS NULL OR n.status <> ''submitted''
         OR NOT EXISTS (
           SELECT 1 FROM need_evidence e
            WHERE e.organization_id = n.organization_id AND e.need_id = n.id
              AND e.review_status = ''verified''
         )
         OR (
           n.organization_id <> NEW.candidate_owner_organization_id
           AND NOT EXISTS (
             SELECT 1 FROM need_sharing_consent_current consent
              WHERE consent.source_organization_id = n.organization_id
                AND consent.need_id = n.id AND consent.action = ''granted''
                AND consent.expires_at > now()
                AND (
                  consent.sharing_scope = ''public''
                  OR (
                    consent.sharing_scope = ''consortium''
                    AND NEW.candidate_owner_organization_id = ANY(consent.audience_organization_ids)
                    AND EXISTS (
                      SELECT 1 FROM need_consortium_invitation_current invitation
                       WHERE invitation.source_organization_id = n.organization_id
                         AND invitation.need_id = n.id
                         AND invitation.consent_event_id = consent.consent_event_id
                         AND invitation.recipient_organization_id = NEW.candidate_owner_organization_id
                         AND invitation.action = ''accepted''
                         AND invitation.invitation_expires_at > now()
                    )
                  )
                )
           )
         )
       )
  ) INTO source_access_valid;
  IF candidate.id IS NULL OR revision.id IS NULL OR candidate.lifecycle_state <> ''approved''
     OR candidate.version <> NEW.candidate_version
     OR revision.snapshot_sha256 <> NEW.candidate_snapshot_sha256
     OR total_originators < 1 OR total_originators <> approved_originators
     OR source_access_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION ''funder_engagement_candidate_not_currently_approved'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
ALTER FUNCTION guard_opportunity_funder_engagement_insert() OWNER TO opengrant_concept_governor;

CREATE TRIGGER opportunity_funder_engagement_insert_guard
  BEFORE INSERT ON opportunity_funder_engagements
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funder_engagement_insert();

CREATE FUNCTION guard_opportunity_funder_engagement_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  engagement opportunity_funder_engagements%ROWTYPE;
  latest_action text;
BEGIN
  SELECT * INTO engagement FROM opportunity_funder_engagements WHERE id = NEW.engagement_id;
  IF NOT FOUND OR NEW.actor_organization_id NOT IN (
      engagement.candidate_owner_organization_id, engagement.funder_organization_id)
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.actor_organization_id AND m.principal_id = NEW.actor_principal_id
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''funder_engagement_party_authorization_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO latest_action FROM opportunity_funder_engagement_events
   WHERE engagement_id = NEW.engagement_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF NEW.action = ''interest_declared'' THEN
    IF NEW.actor_organization_id <> engagement.funder_organization_id OR latest_action IS NOT NULL THEN
      RAISE EXCEPTION ''funder_interest_declaration_order_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF latest_action IS NULL OR latest_action IN (''interest_withdrawn'',''closed'') THEN
    RAISE EXCEPTION ''funder_engagement_is_not_active'' USING ERRCODE = ''55000'';
  ELSIF NEW.action = ''interest_withdrawn'' AND NEW.actor_organization_id <> engagement.funder_organization_id THEN
    RAISE EXCEPTION ''only_funder_may_withdraw_interest'' USING ERRCODE = ''42501'';
  ELSIF NEW.action = ''indicative_terms_issued'' AND NEW.actor_organization_id <> engagement.funder_organization_id THEN
    RAISE EXCEPTION ''only_funder_may_issue_indicative_terms'' USING ERRCODE = ''42501'';
  ELSIF NEW.action = ''due_diligence_submitted'' AND NEW.actor_organization_id <> engagement.candidate_owner_organization_id THEN
    RAISE EXCEPTION ''only_originator_may_submit_due_diligence'' USING ERRCODE = ''42501'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_funder_engagement_event_guard
  BEFORE INSERT ON opportunity_funder_engagement_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funder_engagement_event();

CREATE FUNCTION guard_opportunity_funding_commitment_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  engagement opportunity_funder_engagements%ROWTYPE;
  latest_action text;
BEGIN
  SELECT * INTO engagement FROM opportunity_funder_engagements WHERE id = NEW.engagement_id;
  SELECT action INTO latest_action FROM opportunity_funder_engagement_events
   WHERE engagement_id = NEW.engagement_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF engagement.id IS NULL OR NEW.proposed_by_organization_id <> engagement.funder_organization_id
     OR latest_action IS NULL OR latest_action IN (''interest_withdrawn'',''closed'')
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.proposed_by_organization_id
         AND m.principal_id = NEW.created_by AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''funding_commitment_funder_proposal_required'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_funding_commitment_insert_guard
  BEFORE INSERT ON opportunity_funding_commitments
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funding_commitment_insert();

CREATE FUNCTION guard_opportunity_funding_commitment_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  commitment opportunity_funding_commitments%ROWTYPE;
  engagement opportunity_funder_engagements%ROWTYPE;
  accepted_count integer;
  executed_count integer;
  latest_action text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(''funding-commitment:'' || NEW.commitment_id::text, 0));
  SELECT count(DISTINCT actor_organization_id)::int INTO executed_count
    FROM opportunity_funding_commitment_events
   WHERE commitment_id = NEW.commitment_id AND action = ''agreement_confirmed'';
  SELECT * INTO commitment FROM opportunity_funding_commitments WHERE id = NEW.commitment_id;
  SELECT * INTO engagement FROM opportunity_funder_engagements WHERE id = commitment.engagement_id;
  IF NOT FOUND OR NEW.actor_organization_id NOT IN (
      engagement.candidate_owner_organization_id, engagement.funder_organization_id)
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.actor_organization_id AND m.principal_id = NEW.actor_principal_id
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''funding_commitment_party_authorization_required'' USING ERRCODE = ''42501'';
  END IF;
  SELECT action INTO latest_action FROM opportunity_funding_commitment_events
   WHERE commitment_id = NEW.commitment_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF latest_action = ''cancelled'' THEN
    RAISE EXCEPTION ''funding_commitment_already_cancelled'' USING ERRCODE = ''55000'';
  END IF;
  IF NEW.action = ''accepted'' THEN
    IF latest_action IS NOT NULL OR NEW.actor_organization_id <> engagement.candidate_owner_organization_id
       OR NOT EXISTS (SELECT 1 FROM opportunity_funder_engagement_events e
         WHERE e.engagement_id = engagement.id AND e.action IN (''interest_declared'',''indicative_terms_issued''))
       OR EXISTS (SELECT 1 FROM opportunity_funder_engagement_events e
         WHERE e.engagement_id = engagement.id AND e.action IN (''interest_withdrawn'',''closed'')) THEN
      RAISE EXCEPTION ''funding_commitment_acceptance_order_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''agreement_confirmed'' THEN
    SELECT count(*)::int INTO accepted_count FROM opportunity_funding_commitment_events
      WHERE commitment_id = NEW.commitment_id AND action = ''accepted'';
    SELECT count(DISTINCT actor_organization_id)::int INTO executed_count
      FROM opportunity_funding_commitment_events
      WHERE commitment_id = NEW.commitment_id AND action = ''agreement_confirmed'';
    IF accepted_count <> 1 OR executed_count >= 2 OR NEW.agreement_url IS NULL OR NEW.agreement_sha256 IS NULL
       OR (executed_count > 0 AND NOT EXISTS (
         SELECT 1 FROM opportunity_funding_commitment_events prior
          WHERE prior.commitment_id = NEW.commitment_id AND prior.action = ''agreement_confirmed''
            AND prior.actor_organization_id <> NEW.actor_organization_id
            AND prior.agreement_sha256 = NEW.agreement_sha256
       )) THEN
      RAISE EXCEPTION ''funding_agreement_requires_matching_dual_party_confirmation'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''cancelled'' THEN
    IF NEW.reason IS NULL OR executed_count > 0 THEN
      RAISE EXCEPTION ''funding_commitment_cancellation_reason_required'' USING ERRCODE = ''22023'';
    END IF;
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_funding_commitment_event_guard
  BEFORE INSERT ON opportunity_funding_commitment_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funding_commitment_event();

CREATE FUNCTION guard_opportunity_funding_disbursement_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  commitment opportunity_funding_commitments%ROWTYPE;
  engagement opportunity_funder_engagements%ROWTYPE;
  agreement_confirmations integer;
  scheduled_total numeric(18,2);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(''funding-commitment:'' || NEW.commitment_id::text, 0));
  SELECT * INTO commitment FROM opportunity_funding_commitments WHERE id = NEW.commitment_id;
  SELECT * INTO engagement FROM opportunity_funder_engagements WHERE id = commitment.engagement_id;
  SELECT count(DISTINCT actor_organization_id)::int INTO agreement_confirmations
    FROM opportunity_funding_commitment_events
   WHERE commitment_id = NEW.commitment_id AND action = ''agreement_confirmed'';
  SELECT coalesce(sum(amount),0) INTO scheduled_total
    FROM opportunity_funding_disbursements WHERE commitment_id = NEW.commitment_id;
  IF commitment.id IS NULL OR engagement.id IS NULL OR NEW.created_by_organization_id <> engagement.funder_organization_id
     OR NEW.currency <> commitment.currency
     OR agreement_confirmations <> 2
     OR scheduled_total + NEW.amount > commitment.amount THEN
    RAISE EXCEPTION ''funding_disbursement_requires_executed_commitment_and_available_balance'' USING ERRCODE = ''55000'';
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_funding_disbursement_insert_guard
  BEFORE INSERT ON opportunity_funding_disbursements
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funding_disbursement_insert();

CREATE FUNCTION guard_opportunity_funding_disbursement_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS '
DECLARE
  disbursement opportunity_funding_disbursements%ROWTYPE;
  commitment opportunity_funding_commitments%ROWTYPE;
  engagement opportunity_funder_engagements%ROWTYPE;
  prior_paid integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(''funding-disbursement:'' || NEW.disbursement_id::text, 0));
  SELECT * INTO disbursement FROM opportunity_funding_disbursements WHERE id = NEW.disbursement_id;
  SELECT * INTO commitment FROM opportunity_funding_commitments WHERE id = disbursement.commitment_id;
  SELECT * INTO engagement FROM opportunity_funder_engagements WHERE id = commitment.engagement_id;
  IF NOT FOUND OR NEW.actor_organization_id NOT IN (
      engagement.candidate_owner_organization_id, engagement.funder_organization_id)
     OR NOT EXISTS (SELECT 1 FROM organization_memberships m
       WHERE m.organization_id = NEW.actor_organization_id AND m.principal_id = NEW.actor_principal_id
         AND m.role IN (''owner'',''admin'')) THEN
    RAISE EXCEPTION ''funding_disbursement_party_authorization_required'' USING ERRCODE = ''42501'';
  END IF;
  IF NEW.action = ''paid'' THEN
    IF NEW.actor_organization_id <> engagement.funder_organization_id
       OR NEW.paid_at IS NULL OR NEW.transfer_reference IS NULL
       OR NEW.evidence_url IS NULL OR NEW.evidence_sha256 IS NULL
       OR (SELECT count(DISTINCT actor_organization_id) FROM opportunity_funding_commitment_events
            WHERE commitment_id = commitment.id AND action = ''agreement_confirmed'') <> 2
       OR EXISTS (SELECT 1 FROM opportunity_funding_disbursement_events
            WHERE disbursement_id = NEW.disbursement_id AND action IN (''paid'',''cancelled'')) THEN
      RAISE EXCEPTION ''funding_disbursement_paid_precondition_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''reversed'' THEN
    SELECT count(*)::int INTO prior_paid FROM opportunity_funding_disbursement_events
      WHERE disbursement_id = NEW.disbursement_id AND action = ''paid'';
    IF prior_paid <> 1 OR NEW.actor_organization_id <> engagement.funder_organization_id
       OR NEW.reason IS NULL OR EXISTS (SELECT 1 FROM opportunity_funding_disbursement_events
         WHERE disbursement_id = NEW.disbursement_id AND action = ''reversed'') THEN
      RAISE EXCEPTION ''funding_disbursement_reversal_precondition_invalid'' USING ERRCODE = ''55000'';
    END IF;
  ELSIF NEW.action = ''cancelled'' THEN
    IF EXISTS (SELECT 1 FROM opportunity_funding_disbursement_events
      WHERE disbursement_id = NEW.disbursement_id AND action IN (''paid'',''cancelled'')) OR NEW.reason IS NULL THEN
      RAISE EXCEPTION ''funding_disbursement_cancellation_precondition_invalid'' USING ERRCODE = ''55000'';
    END IF;
  END IF;
  RETURN NEW;
END;
';
CREATE TRIGGER opportunity_funding_disbursement_event_guard
  BEFORE INSERT ON opportunity_funding_disbursement_events
  FOR EACH ROW EXECUTE FUNCTION guard_opportunity_funding_disbursement_event();

CREATE FUNCTION reject_opportunity_funding_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'opportunity_funding_ledger_is_immutable' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER opportunity_funder_engagements_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funder_engagements
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
CREATE TRIGGER opportunity_funder_engagement_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funder_engagement_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
CREATE TRIGGER opportunity_funding_commitments_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funding_commitments
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
CREATE TRIGGER opportunity_funding_commitment_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funding_commitment_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
CREATE TRIGGER opportunity_funding_disbursements_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funding_disbursements
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
CREATE TRIGGER opportunity_funding_disbursement_events_immutable
  BEFORE UPDATE OR DELETE ON opportunity_funding_disbursement_events
  FOR EACH ROW EXECUTE FUNCTION reject_opportunity_funding_ledger_mutation();
