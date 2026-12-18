import { queryInteger, send } from "../../http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handleNeedConsortiumInvitations({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson
}) {
  const collection = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/consortium-invitations$/i);
  const revoke = url.pathname.match(/^\/api\/needs\/([0-9a-f-]{36})\/consortium-invitations\/([0-9a-f-]{36})\/revoke$/i);
  const response = url.pathname.match(/^\/api\/consortium-invitations\/([0-9a-f-]{36})\/(accept|decline)$/i);
  const validIdempotencyKey = value => typeof value === "string" && UUID.test(value);

  if (url.pathname === "/api/consortium-invitations" && req.method === "GET") {
    const data = await postgresStore.listIncomingNeedConsortiumInvitations(principal.subject, organizationId, {
      limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { data, requestId });
    return true;
  }
  if (collection && req.method === "GET") {
    const data = await postgresStore.listNeedConsortiumInvitations(principal.subject, organizationId, collection[1], {
      limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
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
    const body = await readJson(req, 4_096);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.consentEventId !== "string" || !UUID.test(body.consentEventId)
      || typeof body.recipientOrganizationId !== "string" || !UUID.test(body.recipientOrganizationId)) {
      send(res, 422, { error: "invalid_consortium_invitation", requestId });
      return true;
    }
    const data = await postgresStore.inviteNeedConsortiumPartner(
      principal.subject, organizationId, collection[1],
      body.consentEventId, body.recipientOrganizationId, idempotencyKey, requestId
    );
    send(res, data.replayed ? 200 : 201, { data, requestId });
    return true;
  }
  if (response && req.method === "POST") {
    const idempotencyKey = req.headers["idempotency-key"];
    if (!validIdempotencyKey(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const data = await postgresStore.respondToNeedConsortiumInvitation(
      principal.subject, organizationId, response[1],
      response[2].toLowerCase() === "accept" ? "accepted" : "declined",
      idempotencyKey, requestId
    );
    send(res, 200, { data, requestId });
    return true;
  }
  if (revoke && req.method === "POST") {
    const idempotencyKey = req.headers["idempotency-key"];
    if (!validIdempotencyKey(idempotencyKey)) {
      send(res, 400, { error: "valid_idempotency_key_required", requestId });
      return true;
    }
    const data = await postgresStore.revokeNeedConsortiumInvitation(
      principal.subject, organizationId, revoke[1], revoke[2], idempotencyKey, requestId
    );
    send(res, 200, { data, requestId });
    return true;
  }
  return false;
}
