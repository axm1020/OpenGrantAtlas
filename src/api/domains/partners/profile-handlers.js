import { send } from "../../http.js";

function validList(value, maxItems, maxLength) {
  return Array.isArray(value)
    && value.length <= maxItems && value.every(item => typeof item === "string"
      && item.trim().length > 0 && item.length <= maxLength)
    && new Set(value.map(item => item.trim().toLowerCase())).size === value.length;
}

export async function handlePartnerProfile({ req, res, url, requestId, postgresStore, principal, organizationId, readJson, queryInteger }) {
  if (url.pathname === "/api/partner-profile/verification-history") {
    if (req.method !== "GET") return false;
    const data = await postgresStore.listPartnerProfileVerificationHistory(principal.subject, organizationId, {
      limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
      offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
    });
    send(res, 200, { data, requestId });
    return true;
  }

  if (url.pathname !== "/api/partner-profile") return false;

  if (req.method === "GET") {
    const data = await postgresStore.getPartnerProfile(principal.subject, organizationId);
    send(res, 200, { data, requestId });
    return true;
  }

  if (req.method === "PUT") {
    if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      send(res, 415, { error: "application_json_required", requestId });
      return true;
    }
    const body = await readJson(req, 16_384);
    const evidence = body?.evidence;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.publicName !== "string" || !body.publicName.trim() || body.publicName.length > 160
      || (body.legalName !== undefined && body.legalName !== null && (typeof body.legalName !== "string" || body.legalName.trim().length < 1 || body.legalName.length > 200))
      || (body.websiteUrl !== undefined && body.websiteUrl !== null && (typeof body.websiteUrl !== "string" || body.websiteUrl.length > 2048 || !/^https:\/\//i.test(body.websiteUrl)))
      || !validList(body.sectors, 50, 80) || !validList(body.geographies, 100, 80)
      || !validList(body.capabilities, 100, 100)
      || !["private", "discoverable"].includes(body.networkVisibility)
      || !Array.isArray(evidence) || evidence.length > 50
      || evidence.some(item => !item || typeof item !== "object" || Array.isArray(item)
        || typeof item.title !== "string" || item.title.trim().length < 1 || item.title.length > 160
        || typeof item.sourceUrl !== "string" || item.sourceUrl.length > 2048 || !/^https:\/\//i.test(item.sourceUrl)
        || typeof item.contentHash !== "string" || !/^[a-f0-9]{64}$/i.test(item.contentHash)
        || !["official", "research", "first_party"].includes(item.sourceType))) {
      send(res, 422, { error: "invalid_partner_profile", requestId });
      return true;
    }
    const data = await postgresStore.upsertPartnerProfile(principal.subject, organizationId, {
      publicName: body.publicName.trim(), legalName: body.legalName?.trim() || null,
      websiteUrl: body.websiteUrl?.trim() || null, sectors: body.sectors.map(v => v.trim()),
      geographies: body.geographies.map(v => v.trim().toUpperCase()),
      capabilities: body.capabilities.map(v => v.trim()),
      networkVisibility: body.networkVisibility, evidence
    }, requestId);
    send(res, 200, { data, requestId });
    return true;
  }
  return false;
}
