import { createHash, randomUUID } from "node:crypto";

export function attachPartnerCapacityReservationRepository(PostgresStore, helpers) {
  const { assertUuid, appendAuditEvent, canonicalJson } = helpers;
  class PartnerRepositoryMethods extends PostgresStore {
      async createPartnerCapacityReservation(principalId, organizationId, input, idempotencyKey, requestId = null) {
        assertUuid(input.declarationId, "capacity declaration");
        assertUuid(input.providerOrganizationId, "provider organization");
        assertUuid(idempotencyKey, "idempotency key");
        if (input.providerOrganizationId === organizationId) throw new TypeError("A different provider organization is required");
        const fingerprint = createHash("sha256").update(canonicalJson(input)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity-reservation-idempotency:${idempotencyKey}`
          ]);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity:${input.providerOrganizationId}:${input.declarationId}`
          ]);
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM partner_capacity_reservations WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_reservation_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_RESERVATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getPartnerCapacityReservation(client, prior.rows[0].id, true);
          }
          const declaration = await client.query(
            `SELECT declaration_id, organization_id, capacity_quantity, capacity_unit,
                    window_start, window_end
               FROM partner_capacity_directory_public
              WHERE declaration_id = $1 AND organization_id = $2`,
            [input.declarationId, input.providerOrganizationId]
          );
          const supply = declaration.rows[0];
          if (!supply) {
            const error = new Error("partner_capacity_reservation_declaration_not_found");
            error.code = "PARTNER_CAPACITY_RESERVATION_DECLARATION_NOT_FOUND";
            throw error;
          }
          const reservationId = randomUUID();
          const created = await client.query(
            `INSERT INTO partner_capacity_reservations
              (id, declaration_id, provider_organization_id, requester_organization_id,
               quantity, capacity_unit, window_start, window_end, expires_at, created_by,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             RETURNING id`,
            [reservationId, input.declarationId, input.providerOrganizationId, organizationId,
              input.quantity, input.capacityUnit, input.windowStart, input.windowEnd,
              input.expiresAt, principalId, idempotencyKey, fingerprint, requestId]
          );
          const eventKey = randomUUID();
          const eventFingerprint = createHash("sha256").update(canonicalJson({
            reservationId, action: "requested"
          })).digest("hex");
          await client.query(
            `INSERT INTO partner_capacity_reservation_events
              (reservation_id, provider_organization_id, requester_organization_id,
               actor_organization_id, actor_principal_id, action, idempotency_key,
               request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,'requested',$6,$7,$8)`,
            [reservationId, input.providerOrganizationId, organizationId,
              organizationId, principalId, eventKey, eventFingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: "partner.capacity_reservation_requested",
            resourceType: "partner_capacity_reservation", resourceId: reservationId, requestId,
            payload: { declarationId: input.declarationId, providerOrganizationId: input.providerOrganizationId,
              quantity: input.quantity, capacityUnit: input.capacityUnit,
              windowStart: input.windowStart, windowEnd: input.windowEnd, expiresAt: input.expiresAt }
          });
          return this.getPartnerCapacityReservation(client, reservationId, false);
        });
      }


      async transitionPartnerCapacityReservation(principalId, organizationId, reservationId, action, reason, idempotencyKey, requestId = null) {
        assertUuid(reservationId, "capacity reservation");
        assertUuid(idempotencyKey, "idempotency key");
        if (!["provider_approved","requester_confirmed","declined","released","consumed","expired"].includes(action)) {
          throw new TypeError("Unsupported capacity reservation transition");
        }
        const normalizedReason = typeof reason === "string" ? reason.trim() : null;
        if (["declined","released","expired"].includes(action)
          && (!normalizedReason || normalizedReason.length < 3 || normalizedReason.length > 1000)) {
          throw new TypeError("A bounded reason is required for this reservation transition");
        }
        const payload = { reservationId, action, reason: normalizedReason };
        const fingerprint = createHash("sha256").update(canonicalJson(payload)).digest("hex");
        return this.withTenant(principalId, organizationId, "administer", async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `partner-capacity-reservation-idempotency:${idempotencyKey}`
          ]);
          const reservation = await client.query(
            "SELECT * FROM partner_capacity_reservations WHERE id = $1",
            [reservationId]
          );
          if (!reservation.rows[0]) {
            const error = new Error("partner_capacity_reservation_not_found");
            error.code = "PARTNER_CAPACITY_RESERVATION_NOT_FOUND";
            throw error;
          }
          const prior = await client.query(
            "SELECT id, request_fingerprint FROM partner_capacity_reservation_events WHERE idempotency_key = $1",
            [idempotencyKey]
          );
          if (prior.rows[0]) {
            if (prior.rows[0].request_fingerprint !== fingerprint) {
              const error = new Error("partner_capacity_reservation_idempotency_key_reused");
              error.code = "PARTNER_CAPACITY_RESERVATION_IDEMPOTENCY_KEY_REUSED";
              throw error;
            }
            return this.getPartnerCapacityReservation(client, reservationId, true);
          }
          const inserted = await client.query(
            `INSERT INTO partner_capacity_reservation_events
              (reservation_id, provider_organization_id, requester_organization_id,
               actor_organization_id, actor_principal_id, action, reason,
               idempotency_key, request_fingerprint, request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING id`,
            [reservationId, reservation.rows[0].provider_organization_id,
              reservation.rows[0].requester_organization_id, organizationId,
              principalId, action, normalizedReason, idempotencyKey, fingerprint, requestId]
          );
          await appendAuditEvent(client, {
            organizationId, principalId, action: `partner.capacity_reservation_${action}`,
            resourceType: "partner_capacity_reservation", resourceId: reservationId, requestId,
            payload: { eventId: inserted.rows[0].id, reason: normalizedReason }
          });
          return this.getPartnerCapacityReservation(client, reservationId, false);
        });
      }


      async getPartnerCapacityReservation(client, reservationId, replayed = false) {
        const result = await client.query(
          `SELECT r.id, r.declaration_id, r.provider_organization_id, r.requester_organization_id,
                  r.quantity, r.capacity_unit, r.window_start, r.window_end, r.expires_at,
                  r.created_by, r.created_at, latest.action AS latest_action,
                  latest.actor_organization_id AS latest_actor_organization_id,
                  latest.reason AS latest_reason, latest.created_at AS latest_event_at,
                  COALESCE((SELECT json_agg(json_build_object(
                    'id', e.id, 'action', e.action, 'actorOrganizationId', e.actor_organization_id,
                    'reason', e.reason, 'requestId', e.request_id, 'createdAt', e.created_at
                  ) ORDER BY e.created_at, e.id)
                    FROM partner_capacity_reservation_events e WHERE e.reservation_id = r.id), '[]'::json) AS events
             FROM partner_capacity_reservations r
             LEFT JOIN LATERAL (
               SELECT action, actor_organization_id, reason, created_at
                 FROM partner_capacity_reservation_events
                WHERE reservation_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
             ) latest ON true
            WHERE r.id = $1`,
          [reservationId]
        );
        return result.rows[0] ? { ...result.rows[0], replayed } : null;
      }


      async listPartnerCapacityReservations(principalId, organizationId, { limit = 50, offset = 0 } = {}) {
        const safeLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
        const safeOffset = Number.isSafeInteger(offset) ? Math.min(1000000, Math.max(0, offset)) : 0;
        return this.withTenant(principalId, organizationId, "administer", async client => {
          const result = await client.query(
            `SELECT r.id, r.declaration_id, r.provider_organization_id, r.requester_organization_id,
                    r.quantity, r.capacity_unit, r.window_start, r.window_end, r.expires_at,
                    r.created_at, latest.action AS latest_action,
                    latest.actor_organization_id AS latest_actor_organization_id,
                    latest.reason AS latest_reason, latest.created_at AS latest_event_at,
                    COALESCE((SELECT json_agg(json_build_object(
                      'id', e.id, 'action', e.action, 'actorOrganizationId', e.actor_organization_id,
                      'reason', e.reason, 'requestId', e.request_id, 'createdAt', e.created_at
                    ) ORDER BY e.created_at, e.id)
                      FROM partner_capacity_reservation_events e WHERE e.reservation_id = r.id), '[]'::json) AS events
               FROM partner_capacity_reservations r
               LEFT JOIN LATERAL (
                 SELECT action, actor_organization_id, reason, created_at
                   FROM partner_capacity_reservation_events
                  WHERE reservation_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
              WHERE r.provider_organization_id = $1 OR r.requester_organization_id = $1
              ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`,
            [organizationId, safeLimit, safeOffset]
          );
          return { data: result.rows, limit: safeLimit, offset: safeOffset };
        });
      }


  }
  for (const name of Object.getOwnPropertyNames(PartnerRepository.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(
      PostgresStore.prototype,
      name,
  }
  for (const name of Object.getOwnPropertyNames(PartnerRepositoryMethods.prototype)) {
    if (name === "constructor") continue;
    Object.defineProperty(PostgresStore.prototype, name,
      Object.getOwnPropertyDescriptor(PartnerRepositoryMethods.prototype, name));
  }
}
