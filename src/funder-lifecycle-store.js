import { createHash, randomUUID } from "node:crypto";

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function assertUuid(value, label) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new TypeError("A valid " + label + " identifier is required");
  }
}

async function audit(client, organizationId, principalId, action, resourceType, resourceId, requestId, payload = {}) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [organizationId]);
  const previous = await client.query("SELECT sequence_no, event_hash FROM audit_events WHERE organization_id = $1 ORDER BY sequence_no DESC LIMIT 1", [organizationId]);
  const sequence = BigInt(previous.rows[0]?.sequence_no ?? 0) + 1n;
  const previousHash = previous.rows[0]?.event_hash ?? null;
  const occurredAt = new Date().toISOString();
  const event = { organizationId, sequence: sequence.toString(), principalId, action, resourceType,
    resourceId: String(resourceId), requestId, payload, previousHash, occurredAt };
  const eventHash = createHash("sha256").update(canonicalJson(event)).digest("hex");
  await client.query(
    "INSERT INTO audit_events (organization_id, sequence_no, actor_principal_id, action, resource_type, resource_id, request_id, payload, previous_hash, event_hash, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)",
    [organizationId, sequence.toString(), principalId, action, resourceType, String(resourceId),
      requestId, JSON.stringify(payload), previousHash, eventHash, occurredAt]
  );
}

export function attachFunderLifecycle(PostgresStore) {
  Object.assign(PostgresStore.prototype, {
    async createFunderEngagement(principalId, organizationId, input, idempotencyKey, requestId = null) {
      assertUuid(organizationId, "funder organization");
      assertUuid(input?.candidateOwnerOrganizationId, "candidate owner organization");
      assertUuid(input?.candidateId, "candidate");
      assertUuid(idempotencyKey, "idempotency key");
      if (!Number.isSafeInteger(input.candidateVersion) || input.candidateVersion < 1
        || typeof input.candidateSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.candidateSnapshotSha256)) {
        throw new TypeError("A current approved candidate revision and snapshot hash are required");
      }
      const payload = { candidateOwnerOrganizationId: input.candidateOwnerOrganizationId, candidateId: input.candidateId,
        candidateVersion: input.candidateVersion, candidateSnapshotSha256: input.candidateSnapshotSha256 };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["funder-engagement:" + organizationId + ":" + input.candidateId]);
        const prior = await client.query("SELECT * FROM opportunity_funder_engagements WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funder_engagement_idempotency_key_reused"), { code: "FUNDER_ENGAGEMENT_IDEMPOTENCY_KEY_REUSED" });
          return { ...prior.rows[0], replayed: true };
        }
        const existing = await client.query("SELECT * FROM opportunity_funder_engagements WHERE candidate_owner_organization_id = $1 AND candidate_id = $2 AND candidate_version = $3 AND funder_organization_id = $4",
          [input.candidateOwnerOrganizationId, input.candidateId, input.candidateVersion, organizationId]);
        if (existing.rows[0]) return { ...existing.rows[0], replayed: true };
        const inserted = await client.query(
          "INSERT INTO opportunity_funder_engagements (candidate_owner_organization_id, funder_organization_id, candidate_id, candidate_version, candidate_snapshot_sha256, created_by, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
          [input.candidateOwnerOrganizationId, organizationId, input.candidateId, input.candidateVersion,
            input.candidateSnapshotSha256, principalId, idempotencyKey, fingerprint, requestId]);
        const engagement = inserted.rows[0];
        await client.query(
          "INSERT INTO opportunity_funder_engagement_events (engagement_id, actor_organization_id, actor_principal_id, action, details, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,'interest_declared',$4::jsonb,$5,$6,$7)",
          [engagement.id, organizationId, principalId, JSON.stringify({ source: "funder_portal" }), randomUUID(), fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funder_engagement.interest_declared", "opportunity_funder_engagement", engagement.id, requestId,
          { candidateId: input.candidateId, candidateOwnerOrganizationId: input.candidateOwnerOrganizationId, candidateVersion: input.candidateVersion });
        return { ...engagement, latest_action: "interest_declared", replayed: false };
      });
    },

    async listFunderEngagements(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
      const safeOffset = Number.isSafeInteger(offset) ? Math.min(1000000, Math.max(0, offset)) : 0;
      return this.withTenant(principalId, organizationId, "read", async client => {
        const result = await client.query(
          "SELECT e.*, coalesce(latest.action, 'interest_declared') AS latest_action, latest.note AS latest_note, latest.created_at AS latest_event_at, (SELECT count(*)::int FROM opportunity_funding_commitments c WHERE c.engagement_id = e.id) AS commitment_count FROM opportunity_funder_engagements e LEFT JOIN LATERAL (SELECT action, note, created_at FROM opportunity_funder_engagement_events WHERE engagement_id = e.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true ORDER BY e.created_at DESC, e.id ASC LIMIT $1 OFFSET $2",
          [safeLimit, safeOffset]);
        const total = await client.query("SELECT count(*)::int AS count FROM opportunity_funder_engagements");
        return { data: result.rows, count: total.rows[0]?.count ?? 0, limit: safeLimit, offset: safeOffset };
      });
    },

    async transitionFunderEngagement(principalId, organizationId, engagementId, action, input, idempotencyKey, requestId = null) {
      assertUuid(engagementId, "funder engagement"); assertUuid(idempotencyKey, "idempotency key");
      if (!["interest_withdrawn", "due_diligence_requested", "due_diligence_submitted", "indicative_terms_issued", "closed"].includes(action)) throw new TypeError("Unsupported funder engagement transition");
      const note = typeof input?.note === "string" ? input.note.trim() : null;
      const details = input?.details && typeof input.details === "object" && !Array.isArray(input.details) ? input.details : {};
      if ((note !== null && (note.length < 3 || note.length > 2000)) || Buffer.byteLength(canonicalJson(details), "utf8") > 12000) throw new TypeError("Engagement note or details exceed allowed bounds");
      const payload = { engagementId, action, note, details };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        const prior = await client.query("SELECT request_fingerprint FROM opportunity_funder_engagement_events WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funder_engagement_idempotency_key_reused"), { code: "FUNDER_ENGAGEMENT_IDEMPOTENCY_KEY_REUSED" });
          return this.getFunderEngagement(client, engagementId, true);
        }
        const event = await client.query(
          "INSERT INTO opportunity_funder_engagement_events (engagement_id, actor_organization_id, actor_principal_id, action, note, details, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9) RETURNING id",
          [engagementId, organizationId, principalId, action, note, JSON.stringify(details), idempotencyKey, fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funder_engagement." + action, "opportunity_funder_engagement", engagementId, requestId, { eventId: event.rows[0].id, note });
        return this.getFunderEngagement(client, engagementId);
      });
    },

    async getFunderEngagement(client, engagementId, replayed = false) {
      const result = await client.query(
        "SELECT e.*, latest.action AS latest_action, latest.note AS latest_note, latest.created_at AS latest_event_at, (SELECT count(*)::int FROM opportunity_funding_commitments c WHERE c.engagement_id = e.id) AS commitment_count FROM opportunity_funder_engagements e LEFT JOIN LATERAL (SELECT action, note, created_at FROM opportunity_funder_engagement_events WHERE engagement_id = e.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true WHERE e.id = $1",
        [engagementId]);
      return result.rows[0] ? { ...result.rows[0], replayed } : null;
    },

    async createFundingCommitment(principalId, organizationId, input, idempotencyKey, requestId = null) {
      assertUuid(input?.engagementId, "funder engagement"); assertUuid(idempotencyKey, "idempotency key");
      if (typeof input?.amount !== "number" || !Number.isFinite(input.amount) || input.amount <= 0 || input.amount > 1000000000000 || Math.round(input.amount * 100) !== input.amount * 100
        || !/^[A-Z]{3}$/.test(input.currency || "") || !input.termsSnapshot || typeof input.termsSnapshot !== "object" || Array.isArray(input.termsSnapshot)
        || Buffer.byteLength(canonicalJson(input.termsSnapshot), "utf8") > 20000
        || (input.commitmentReference != null && (typeof input.commitmentReference !== "string" || input.commitmentReference.trim().length > 160))) {
        throw new TypeError("A positive amount, ISO currency, bounded terms snapshot, and optional reference are required");
      }
      const payload = { engagementId: input.engagementId, amount: input.amount, currency: input.currency, termsSnapshot: input.termsSnapshot, commitmentReference: input.commitmentReference || null };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["funding-commitment-create:" + input.engagementId]);
        const prior = await client.query("SELECT * FROM opportunity_funding_commitments WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funding_commitment_idempotency_key_reused"), { code: "FUNDING_COMMITMENT_IDEMPOTENCY_KEY_REUSED" });
          return { ...prior.rows[0], replayed: true };
        }
        const inserted = await client.query(
          "INSERT INTO opportunity_funding_commitments (engagement_id, proposed_by_organization_id, amount, currency, terms_snapshot, commitment_reference, created_by, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10) RETURNING *",
          [input.engagementId, organizationId, input.amount, input.currency, JSON.stringify(input.termsSnapshot), input.commitmentReference?.trim() || null, principalId, idempotencyKey, fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funding_commitment.proposed", "opportunity_funding_commitment", inserted.rows[0].id, requestId,
          { engagementId: input.engagementId, amount: input.amount, currency: input.currency });
        return { ...inserted.rows[0], latest_action: "proposed", agreement_confirmations: 0, replayed: false };
      });
    },

    async listFundingCommitments(principalId, organizationId, engagementId = null) {
      if (engagementId) assertUuid(engagementId, "funder engagement");
      return this.withTenant(principalId, organizationId, "read", async client => {
        const result = await client.query(
          "SELECT c.*, coalesce(latest.action, 'proposed') AS latest_action, (SELECT count(DISTINCT ev.actor_organization_id)::int FROM opportunity_funding_commitment_events ev WHERE ev.commitment_id = c.id AND ev.action = 'agreement_confirmed') AS agreement_confirmations, (SELECT coalesce(sum(d.amount),0)::numeric(18,2) FROM opportunity_funding_disbursements d WHERE d.commitment_id = c.id) AS scheduled_amount FROM opportunity_funding_commitments c LEFT JOIN LATERAL (SELECT action FROM opportunity_funding_commitment_events WHERE commitment_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true WHERE ($1::uuid IS NULL OR c.engagement_id = $1) ORDER BY c.created_at DESC, c.id ASC",
          [engagementId]);
        return { data: result.rows };
      });
    },

    async transitionFundingCommitment(principalId, organizationId, commitmentId, action, input, idempotencyKey, requestId = null) {
      assertUuid(commitmentId, "funding commitment"); assertUuid(idempotencyKey, "idempotency key");
      if (!["accepted", "agreement_confirmed", "cancelled"].includes(action)) throw new TypeError("Unsupported funding commitment transition");
      const agreementUrl = input?.agreementUrl == null ? null : String(input.agreementUrl).trim();
      const agreementSha256 = input?.agreementSha256 == null ? null : String(input.agreementSha256).trim().toLowerCase();
      const agreementReference = input?.agreementReference == null ? null : String(input.agreementReference).trim();
      const reason = input?.reason == null ? null : String(input.reason).trim();
      if (action === "agreement_confirmed" && (!/^https:\/\//i.test(agreementUrl || "") || !/^[a-f0-9]{64}$/.test(agreementSha256 || ""))) throw new TypeError("Agreement confirmation requires an HTTPS document reference and SHA-256 hash");
      if (action === "cancelled" && (!reason || reason.length < 3 || reason.length > 2000)) throw new TypeError("A cancellation reason is required");
      const payload = { commitmentId, action, agreementUrl, agreementSha256, agreementReference, reason };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["funding-commitment:" + commitmentId]);
        const prior = await client.query("SELECT request_fingerprint FROM opportunity_funding_commitment_events WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funding_commitment_idempotency_key_reused"), { code: "FUNDING_COMMITMENT_IDEMPOTENCY_KEY_REUSED" });
          return this.getFundingCommitment(client, commitmentId, true);
        }
        const event = await client.query(
          "INSERT INTO opportunity_funding_commitment_events (commitment_id, actor_organization_id, actor_principal_id, action, agreement_reference, agreement_url, agreement_sha256, reason, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
          [commitmentId, organizationId, principalId, action, agreementReference, agreementUrl, agreementSha256, reason, idempotencyKey, fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funding_commitment." + action, "opportunity_funding_commitment", commitmentId, requestId, { eventId: event.rows[0].id, agreementSha256, reason });
        return this.getFundingCommitment(client, commitmentId);
      });
    },

    async getFundingCommitment(client, commitmentId, replayed = false) {
      const result = await client.query(
        "SELECT c.*, coalesce(latest.action, 'proposed') AS latest_action, (SELECT count(DISTINCT ev.actor_organization_id)::int FROM opportunity_funding_commitment_events ev WHERE ev.commitment_id = c.id AND ev.action = 'agreement_confirmed') AS agreement_confirmations, (SELECT coalesce(sum(d.amount),0)::numeric(18,2) FROM opportunity_funding_disbursements d WHERE d.commitment_id = c.id) AS scheduled_amount FROM opportunity_funding_commitments c LEFT JOIN LATERAL (SELECT action FROM opportunity_funding_commitment_events WHERE commitment_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true WHERE c.id = $1",
        [commitmentId]);
      return result.rows[0] ? { ...result.rows[0], replayed } : null;
    },

    async createFundingDisbursement(principalId, organizationId, input, idempotencyKey, requestId = null) {
      assertUuid(input?.commitmentId, "funding commitment"); assertUuid(idempotencyKey, "idempotency key");
      if (!Number.isSafeInteger(input?.installmentNumber) || input.installmentNumber < 1
        || typeof input?.amount !== "number" || !Number.isFinite(input.amount) || input.amount <= 0 || Math.round(input.amount * 100) !== input.amount * 100
        || !/^[A-Z]{3}$/.test(input.currency || "") || typeof input?.scheduledDate !== "string"
        || !/^\d{4}-\d{2}-\d{2}$/.test(input.scheduledDate)) {
        throw new TypeError("A positive installment, ISO currency, and valid scheduled date are required");
      }
      const payload = { commitmentId: input.commitmentId, installmentNumber: input.installmentNumber, amount: input.amount, currency: input.currency, scheduledDate: input.scheduledDate };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["funding-commitment:" + input.commitmentId]);
        const prior = await client.query("SELECT * FROM opportunity_funding_disbursements WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funding_disbursement_idempotency_key_reused"), { code: "FUNDING_DISBURSEMENT_IDEMPOTENCY_KEY_REUSED" });
          return { ...prior.rows[0], replayed: true };
        }
        const inserted = await client.query(
          "INSERT INTO opportunity_funding_disbursements (commitment_id, installment_number, amount, currency, scheduled_date, created_by_organization_id, created_by, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
          [input.commitmentId, input.installmentNumber, input.amount, input.currency, input.scheduledDate, organizationId, principalId, idempotencyKey, fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funding_disbursement.scheduled", "opportunity_funding_disbursement", inserted.rows[0].id, requestId,
          { commitmentId: input.commitmentId, installmentNumber: input.installmentNumber, amount: input.amount, currency: input.currency, scheduledDate: input.scheduledDate });
        return { ...inserted.rows[0], latest_action: "scheduled", replayed: false };
      });
    },

    async listFundingDisbursements(principalId, organizationId, commitmentId) {
      assertUuid(commitmentId, "funding commitment");
      return this.withTenant(principalId, organizationId, "read", async client => {
        const result = await client.query(
          "SELECT d.*, coalesce(latest.action, 'scheduled') AS latest_action, latest.paid_at, latest.transfer_reference, latest.evidence_url, latest.evidence_sha256, latest.reason FROM opportunity_funding_disbursements d LEFT JOIN LATERAL (SELECT action, paid_at, transfer_reference, evidence_url, evidence_sha256, reason FROM opportunity_funding_disbursement_events WHERE disbursement_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true WHERE d.commitment_id = $1 ORDER BY d.installment_number ASC",
          [commitmentId]);
        return { data: result.rows };
      });
    },

    async transitionFundingDisbursement(principalId, organizationId, disbursementId, action, input, idempotencyKey, requestId = null) {
      assertUuid(disbursementId, "funding disbursement"); assertUuid(idempotencyKey, "idempotency key");
      if (!["paid", "reversed", "cancelled"].includes(action)) throw new TypeError("Unsupported funding disbursement transition");
      const paidAt = input?.paidAt == null ? null : new Date(input.paidAt);
      const transferReference = input?.transferReference == null ? null : String(input.transferReference).trim();
      const evidenceUrl = input?.evidenceUrl == null ? null : String(input.evidenceUrl).trim();
      const evidenceSha256 = input?.evidenceSha256 == null ? null : String(input.evidenceSha256).trim().toLowerCase();
      const reason = input?.reason == null ? null : String(input.reason).trim();
      if (action === "paid" && (!paidAt || !Number.isFinite(paidAt.getTime()) || !transferReference || transferReference.length > 200
        || !/^https:\/\//i.test(evidenceUrl || "") || !/^[a-f0-9]{64}$/.test(evidenceSha256 || ""))) {
        throw new TypeError("A paid disbursement requires a date, transfer reference, HTTPS evidence, and SHA-256 hash");
      }
      if (["reversed", "cancelled"].includes(action) && (!reason || reason.length < 3 || reason.length > 2000)) throw new TypeError("A reversal or cancellation reason is required");
      const payload = { disbursementId, action, paidAt: paidAt?.toISOString() || null, transferReference, evidenceUrl, evidenceSha256, reason };
      const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      return this.withTenant(principalId, organizationId, "administer", async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["funding-disbursement:" + disbursementId]);
        const prior = await client.query("SELECT request_fingerprint FROM opportunity_funding_disbursement_events WHERE idempotency_key = $1", [idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_fingerprint !== fingerprint) throw Object.assign(new Error("funding_disbursement_idempotency_key_reused"), { code: "FUNDING_DISBURSEMENT_IDEMPOTENCY_KEY_REUSED" });
          return this.getFundingDisbursement(client, disbursementId, true);
        }
        const event = await client.query(
          "INSERT INTO opportunity_funding_disbursement_events (disbursement_id, actor_organization_id, actor_principal_id, action, paid_at, transfer_reference, evidence_url, evidence_sha256, reason, idempotency_key, request_fingerprint, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id",
          [disbursementId, organizationId, principalId, action, paidAt, transferReference, evidenceUrl, evidenceSha256, reason, idempotencyKey, fingerprint, requestId]);
        await audit(client, organizationId, principalId, "funding_disbursement." + action, "opportunity_funding_disbursement", disbursementId, requestId,
          { eventId: event.rows[0].id, transferReference, evidenceSha256, reason });
        return this.getFundingDisbursement(client, disbursementId);
      });
    },

    async getFundingDisbursement(client, disbursementId, replayed = false) {
      const result = await client.query(
        "SELECT d.*, coalesce(latest.action, 'scheduled') AS latest_action, latest.paid_at, latest.transfer_reference, latest.evidence_url, latest.evidence_sha256, latest.reason FROM opportunity_funding_disbursements d LEFT JOIN LATERAL (SELECT action, paid_at, transfer_reference, evidence_url, evidence_sha256, reason FROM opportunity_funding_disbursement_events WHERE disbursement_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1) latest ON true WHERE d.id = $1",
        [disbursementId]);
      return result.rows[0] ? { ...result.rows[0], replayed } : null;
    }
  });
}
