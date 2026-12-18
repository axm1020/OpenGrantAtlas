import { send } from "../../http.js";

const IDEMPOTENCY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WITHDRAW_PATTERN = /^\/api\/partner-capacity\/([0-9a-f-]{36})\/withdraw$/i;
const MAX_CAPACITY_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

export async function handlePartnerCapacity({
  req, res, url, requestId, postgresStore, principal, organizationId, queryInteger, readJson
}) {
  if (url.pathname === "/api/partner-capacity" && req.method === "GET") {
    const data = await postgresStore.listPartnerCapacity(principal.subject, organizationId, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000),
      includeHistory: url.searchParams.get("history") === "true"
    });
    send(res, 200, { ...data, requestId });
    return true;
  }

  if (url.pathname === "/api/partner-capacity" && req.method === "POST") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 8_192);
    const start = typeof body?.windowStart === "string" ? Date.parse(body.windowStart) : NaN;
    const end = typeof body?.windowEnd === "string" ? Date.parse(body.windowEnd) : NaN;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.capability !== "string" || body.capability.trim().length < 2 || body.capability.length > 100
      || typeof body.sector !== "string" || body.sector.trim().length < 2 || body.sector.length > 80
      || typeof body.geography !== "string" || !(body.geography.toUpperCase() === "GLOBAL" || /^[A-Za-z]{2}$/.test(body.geography))
      || typeof body.capacityQuantity !== "number" || !Number.isFinite(body.capacityQuantity) || body.capacityQuantity <= 0 || body.capacityQuantity > 1_000_000_000
      || typeof body.capacityUnit !== "string" || !body.capacityUnit.trim() || body.capacityUnit.length > 40
      || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > MAX_CAPACITY_WINDOW_MS
      || typeof body.shareWithNetwork !== "boolean") {
      send(res, 422, { error: "invalid_partner_capacity_declaration", requestId });
      return true;
    }
    const data = await postgresStore.declarePartnerCapacity(principal.subject, organizationId, {
      capability: body.capability.trim(), sector: body.sector.trim(),
      geography: body.geography.toUpperCase(), capacityQuantity: body.capacityQuantity,
      capacityUnit: body.capacityUnit.trim(), windowStart: new Date(start).toISOString(),
      windowEnd: new Date(end).toISOString(), shareWithNetwork: body.shareWithNetwork
    }, idempotencyKey, requestId);
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }

  const withdrawMatch = url.pathname.match(WITHDRAW_PATTERN);
  if (req.method === "POST" && withdrawMatch) {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 2_048);
    if (!body || typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 500) {
      send(res, 422, { error: "invalid_partner_capacity_withdrawal", requestId });
      return true;
    }
    const data = await postgresStore.withdrawPartnerCapacity(principal.subject, organizationId,
      withdrawMatch[1], body.reason, idempotencyKey, requestId);
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }
  return false;
}
