import { send } from "../../http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handleNeedSharingConsents({
  req, res, url, requestId, postgresStore, principal, organizationId, readJson
}) {
  const collection = url.pathname.match(/^\\/api\\/needs\\/([0-9a-f-]{36})\\/sharing-consents$/i);
  const revocation = url.pathname.match(/^\\/api\\/needs\\/([0-9a-f-]{36})\\/sharing-consents\\/(consortium|public)\\/revoke$/i);
  const validIdempotencyKey = value => typeof value === "string" && UUID.test(value);

  if (collection && req.method === "GET") {
    const data = await postgresStore.listNeedSharingConsents(principal.subject, organizationId, collection[1]);
    send(res, 200, { data, requestId });
    return true;
  }
  if (collection && req.method === "POST") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const idempotencyKey = req.headers["idempotency-key"];
    if (!validIdempotencyKey(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const body = await readJson(req, 8_192);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || !["consortium", "public"].includes(body.sharingScope)
      || typeof body.purpose !== "string" || body.purpose.trim().length < 20 || body.purpose.length > 1000
      || typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))
      || (body.sharingScope === "consortium" && !Array.isArray(body.audienceOrganizationIds))
      || (body.sharingScope === "public" && body.audienceOrganizationIds !== undefined
        && (!Array.isArray(body.audienceOrganizationIds) || body.audienceOrganizationIds.length !== 0))) {
      send(res, 422, { error: "invalid_need_sharing_consent", requestId });
      return true;
    }
    const data = await postgresStore.grantNeedSharingConsent(
      principal.subject, organizationId, collection[1], body, idempotencyKey, requestId
    );
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }
  if (revocation && req.method === "POST") {
    const idempotencyKey = req.headers["idempotency-key"];
    if (!validIdempotencyKey(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const data = await postgresStore.revokeNeedSharingConsent(
      principal.subject, organizationId, revocation[1], revocation[2].toLowerCase(), idempotencyKey, requestId
    );
    send(res, 200, { data, requestId });
    return true;
  }
  return false;
}
