import { queryInteger, send } from "../../http.js";

const NEED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handleNeedDeliveryPartnerMatches({ req, res, url, requestId, postgresStore, principal, organizationId, queryInteger: parseInteger = queryInteger }) {
  const match = url.pathname.match(/^\/api\/needs\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/delivery-partners$/i);
  if (!match || req.method !== "GET") return false;
  const data = await postgresStore.matchDeliveryPartnersForNeed(principal.subject, organizationId, match[1], {
    limit: parseInteger(url.searchParams.get("limit"), 20, 1, 50)
  });
  send(res, 200, { data, requestId });
  return true;
}
