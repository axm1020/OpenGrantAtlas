import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

export function partnerProfileFingerprint(profile) {
  if (!profile || typeof profile !== "object") throw new TypeError("A partner profile is required");
  return fingerprint({
    publicName: profile.public_name,
    legalName: profile.legal_name,
    websiteUrl: profile.website_url,
    sectors: profile.sectors,
    geographies: profile.geographies,
    capabilities: profile.capabilities,
    networkVisibility: profile.network_visibility,
    evidence: profile.evidence
  });
}

function assertUuid(value, label) {
  if (typeof value !== "string" || !UUID.test(value)) throw new TypeError(`A valid ${label} UUID is required`);
}

export async function listPartnerProfileReviewQueue(pool, { limit = 50, offset = 0 } = {}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A reviewer database pool is required");
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
  const result = await pool.query(
    `SELECT organization_id, public_name, legal_name, website_url, sectors,
            geographies, capabilities, network_visibility, verification_status,
            evidence, updated_at
       FROM partner_profiles
      WHERE verification_status = 'pending_review'
      ORDER BY updated_at, organization_id
      LIMIT $1 OFFSET $2`,
    [safeLimit, safeOffset]
  );
  return {
    data: result.rows.map(profile => ({
      ...profile,
      profileFingerprint: partnerProfileFingerprint(profile)
    })),
    limit: safeLimit,
    offset: safeOffset
  };
}

export async function listPartnerProfileVerificationHistory(pool, organizationId, { limit = 50, offset = 0 } = {}) {
  assertUuid(organizationId, "organization");
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const safeOffset = Number.isSafeInteger(offset) ? Math.min(1_000_000, Math.max(0, offset)) : 0;
  const result = await pool.query(
    `SELECT id, organization_id, reviewer_principal_id, decision,
            profile_fingerprint, profile_snapshot, note, request_id, created_at
       FROM partner_profile_verification_events
      WHERE organization_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2 OFFSET $3`,
    [organizationId, safeLimit, safeOffset]
  );
  return { data: result.rows, limit: safeLimit, offset: safeOffset };
}

export async function decidePartnerProfileReview(pool, {
  organizationId, reviewer, decision, note, expectedProfileFingerprint, idempotencyKey, requestId = null
}) {
  assertUuid(organizationId, "organization");
  assertUuid(idempotencyKey, "idempotency key");
  if (typeof reviewer !== "string" || !reviewer.trim() || reviewer.length > 255) {
    throw new TypeError("A verified reviewer subject is required");
  }
  if (!["verified", "rejected", "revoked"].includes(decision)) {
    throw new TypeError("Partner review decision must be verified, rejected, or revoked");
  }
  if (typeof note !== "string" || !note.trim() || note.length > 2000) {
    throw new TypeError("Partner review note must contain 1–2000 characters");
  }
  if (typeof expectedProfileFingerprint !== "string" || !SHA256.test(expectedProfileFingerprint)) {
    throw new TypeError("A valid expected partner profile fingerprint is required");
  }
  const input = { organizationId, decision, note: note.trim(), expectedProfileFingerprint };
  const requestFingerprint = fingerprint(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.reviewer_principal_id', $1, true)",
      [reviewer]
    );
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `partner-profile-review:${idempotencyKey}`
    ]);
    const prior = await client.query(
      `SELECT id, request_fingerprint, decision, profile_fingerprint, created_at
         FROM partner_profile_verification_events WHERE idempotency_key = $1`,
      [idempotencyKey]
    );
    if (prior.rows[0]) {
      if (prior.rows[0].request_fingerprint !== requestFingerprint) {
        const error = new Error("partner_profile_review_idempotency_key_reused");
        error.code = "PARTNER_PROFILE_REVIEW_IDEMPOTENCY_KEY_REUSED";
        throw error;
      }
      await client.query("COMMIT");
      return { ...prior.rows[0], replayed: true };
    }

    const selected = await client.query(
      `SELECT organization_id, public_name, legal_name, website_url, sectors,
              geographies, capabilities, network_visibility, verification_status,
              evidence
         FROM partner_profiles WHERE organization_id = $1 FOR UPDATE`,
      [organizationId]
    );
    const profile = selected.rows[0];
    if (!profile) {
      const error = new Error("partner_profile_not_found");
      error.code = "PARTNER_PROFILE_NOT_FOUND";
      throw error;
    }
    const currentFingerprint = partnerProfileFingerprint(profile);
    const allowedState = decision === "revoked"
      ? profile.verification_status === "verified"
      : profile.verification_status === "pending_review";
    if (!allowedState) {
      const error = new Error("partner_profile_review_state_conflict");
      error.code = "PARTNER_PROFILE_REVIEW_STATE_CONFLICT";
      throw error;
    }
    if (currentFingerprint !== expectedProfileFingerprint) {
      const error = new Error("partner_profile_changed_since_review_opened");
      error.code = "PARTNER_PROFILE_SNAPSHOT_CHANGED";
      throw error;
    }
    if (decision === "verified") {
      if (!Array.isArray(profile.evidence) || profile.evidence.length === 0 ||
          profile.evidence.some(item => !item || typeof item !== "object" ||
            typeof item.title !== "string" || !item.title.trim() ||
            typeof item.sourceUrl !== "string" || !item.sourceUrl.startsWith("https://") ||
            typeof item.contentHash !== "string" || !SHA256.test(item.contentHash) ||
            !["official", "research", "first_party"].includes(item.sourceType))) {
        const error = new Error("partner_profile_requires_verifiable_evidence");
        error.code = "PARTNER_PROFILE_EVIDENCE_REQUIRED";
        throw error;
      }
    }
    const status = decision === "revoked" ? "stale" : decision;
    await client.query(
      "UPDATE partner_profiles SET verification_status = $2, updated_at = now() WHERE organization_id = $1",
      [organizationId, status]
    );
    const inserted = await client.query(
      `INSERT INTO partner_profile_verification_events
        (organization_id, reviewer_principal_id, decision, profile_fingerprint, profile_snapshot,
         note, idempotency_key, request_fingerprint, request_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
       RETURNING id, organization_id, reviewer_principal_id, decision,
                 profile_fingerprint, profile_snapshot, note, request_id, created_at`,
      [organizationId, reviewer, decision, currentFingerprint, JSON.stringify(profile), note.trim(),
        idempotencyKey, requestFingerprint, requestId]
    );
    await client.query("COMMIT");
    return { ...inserted.rows[0], verificationStatus: status, replayed: false };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}
