export function queryOpportunities(items, params) {
  const q = String(params.get("q") || "").trim().toLocaleLowerCase().slice(0, 120);
  const status = String(params.get("status") || "").trim().toLocaleLowerCase().slice(0, 40);
  const filtered = items.filter(item => {
    const haystack = [item.name, item.funder, ...(Array.isArray(item.themes) ? item.themes : [])]
      .filter(value => typeof value === "string")
      .join(" ")
      .toLocaleLowerCase();
    return (!q || haystack.includes(q)) &&
      (!status || String(item.status || "").toLocaleLowerCase() === status);
  });
  const integerParam = (key, fallback, min, max) => {
    const raw = params.get(key);
    if (raw === null || !/^-?\d+$/.test(raw.trim())) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  };
  const limit = integerParam("limit", 25, 1, 100);
  const offset = integerParam("offset", 0, 0, Number.MAX_SAFE_INTEGER);
  return {
    data: filtered.slice(offset, offset + limit),
    count: filtered.length,
    limit,
    offset,
    hasMore: offset + limit < filtered.length
  };
}
