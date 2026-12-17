export function normalizeDateFilter(value) {
  if (value === null || value === undefined || value === "") return null;
  const normalized = String(value).trim();
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(normalized) || normalized.startsWith("0000")) {
    throw new TypeError("Deadline filters must use valid YYYY-MM-DD dates");
  }
  const parsed = new Date(normalized + "T00:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized) {
    throw new TypeError("Deadline filters must use valid YYYY-MM-DD dates");
  }
  return normalized;
}

export function queryOpportunities(items, params) {
  const q = String(params.get("q") || "").trim().toLocaleLowerCase().slice(0, 120);
  const status = String(params.get("status") || "").trim().toLocaleLowerCase().slice(0, 40);
  const verification = String(params.get("verification") || "").trim().toLocaleLowerCase().slice(0, 40);
  const sourceHealth = String(params.get("sourceHealth") || "").trim().toLocaleLowerCase().slice(0, 40);
  const applicantType = String(params.get("applicantType") || "").trim().toLocaleLowerCase().slice(0, 40);
  const deadlineFrom = normalizeDateFilter(params.get("deadlineFrom"));
  const deadlineTo = normalizeDateFilter(params.get("deadlineTo"));
  if (deadlineFrom && deadlineTo && deadlineFrom > deadlineTo) throw new TypeError("deadlineFrom must not be after deadlineTo");
  const requestedSort = String(params.get("sort") || "deadline_asc").trim().toLocaleLowerCase();
  const sort = ["deadline_asc", "deadline_desc", "updated_desc", "name_asc"].includes(requestedSort)
    ? requestedSort
    : "deadline_asc";
  const filtered = items.filter(item => {
    const haystack = [item.name, item.summary, item.funder, item.sourceNote, ...(Array.isArray(item.themes) ? item.themes : [])]
      .filter(value => typeof value === "string")
      .join(" ")
      .toLocaleLowerCase();
    const applicants = Array.isArray(item.applicantTypes) ? item.applicantTypes : [];
    return (!q || haystack.includes(q)) &&
      (!status || String(item.status || "").toLocaleLowerCase() === status) &&
      (!verification || String(item.verificationStatus || "unverified").toLocaleLowerCase() === verification) &&
      (!sourceHealth || String(item.sourceHealthStatus || "unknown").toLocaleLowerCase() === sourceHealth) &&
      (!applicantType || applicants.some(value => String(value).toLocaleLowerCase() === applicantType)) &&
      (!deadlineFrom || (item.deadline && String(item.deadline).slice(0, 10) >= deadlineFrom)) &&
      (!deadlineTo || (item.deadline && String(item.deadline).slice(0, 10) <= deadlineTo));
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
  const timestamp = value => {
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const ordered = [...filtered].sort((a, b) => {
    if (sort === "name_asc") {
      const byName = String(a.name || "").localeCompare(String(b.name || ""), "en", { sensitivity: "base" });
      return byName || String(a.id || "").localeCompare(String(b.id || ""));
    }
    const aDate = timestamp(sort === "updated_desc" ? a.updatedAt : a.deadline);
    const bDate = timestamp(sort === "updated_desc" ? b.updatedAt : b.deadline);
    if (aDate === null && bDate !== null) return 1;
    if (bDate === null && aDate !== null) return -1;
    if (aDate !== null && bDate !== null && aDate !== bDate) {
      return sort === "deadline_desc" || sort === "updated_desc" ? bDate - aDate : aDate - bDate;
    }
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
  return {
    data: ordered.slice(offset, offset + limit),
    count: filtered.length,
    limit,
    offset,
    hasMore: offset + limit < ordered.length,
    sort
  };
}
