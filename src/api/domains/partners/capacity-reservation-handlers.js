import { send } from "../../http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COLLECTION = "/api/partner-capacity-reservations";
const TRANSITION = /^\/api\/partner-capacity-reservations\/([0-9a-f-]{36})\/(approve|confirm|decline|release|consume|expire)$/i;

export async function handlePartnerCapacityReservations({
  req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson
}) {
  if (url.pathname === COLLECTION && req.method === "GET") {
    const data = await postgresStore.listPartnerCapacityReservations(principal.subject, organizationId, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1000000)
    });
    send(res, 200, { ...data, requestId });
    return true;
  }

  if (url.pathname === COLLECTION && req.method === "POST") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !UUID.test(key)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 8192);
    const start = typeof body?.windowStart === "string" ? Date.parse(body.windowStart) : NaN;
    const end = typeof body?.windowEnd === "string" ? Date.parse(body.windowEnd) : NaN;
    const expiry = typeof body?.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.declarationId !== "string" || !UUID.test(body.declarationId)
      || typeof body.providerOrganizationId !== "string" || !UUID.test(body.providerOrganizationId)
      || typeof body.quantity !== "number" || !Number.isFinite(body.quantity) || body.quantity <= 0 || body.quantity > 1000000000
      || typeof body.capacityUnit !== "string" || !body.capacityUnit.trim() || body.capacityUnit.length > 40
      || !Number.isFinite(start) || !Number.isFinite(end) || end <= start
      || !Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 14 * 86400000) {
      send(res, 422, { error: "invalid_partner_capacity_reservation", requestId });
      return true;
    }
    const data = await postgresStore.createPartnerCapacityReservation(principal.subject, organizationId, {
      declarationId: body.declarationId, providerOrganizationId: body.providerOrganizationId,
      quantity: body.quantity, capacityUnit: body.capacityUnit.trim(),
      windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
      expiresAt: new Date(expiry).toISOString()
    }, key, requestId);
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }

  const match = url.pathname.match(TRANSITION);
  if (match && req.method === "POST") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !UUID.test(key)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 2048);
    const routeAction = match[2].toLowerCase();
    const reasonRequired = ["decline", "release", "expire"].includes(routeAction);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || (reasonRequired && (typeof body.reason !== "string" || body.reason.trim().length < 3))
      || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 1000))) {
      send(res, 422, { error: "invalid_partner_capacity_reservation_transition", requestId });
      return true;
    }
    const action = ({ approve: "provider_approved", confirm: "requester_confirmed",
      decline: "declined", release: "released", consume: "consumed", expire: "expired" })[routeAction];
    const data = await postgresStore.transitionPartnerCapacityReservation(
      principal.subject, organizationId, match[1], action, body.reason, key, requestId
    );
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }
  return false;
}
