import "./exchange.js";

const cards = document.querySelector("#cards");
const search = document.querySelector("#search");
const count = document.querySelector("#count");
let searchController = null;
let requestSequence = 0;
let searchTimer = null;
const pageSize = 24;
let currentOffset = 0;

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({
  "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
}[c]));
const safeSource = value => {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const reservedSuffixes = [".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".onion"];
    const ipLiteral = /^[0-9]{1,3}(?:[.][0-9]{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
    if (url.protocol !== "https:" || url.username || url.password ||
        (url.port && url.port !== "443") || ipLiteral ||
        hostname === "localhost" || reservedSuffixes.some(suffix => hostname.endsWith(suffix))) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
};
const money = value => value == null ? "Amount varies" : `€${Number(value).toLocaleString("en-US")}`;
const statusLabel = value => String(value || "unverified").replaceAll("_", " ");

function render(list) {
  cards.innerHTML = list.map(opportunity => {
    const source = safeSource(opportunity.sourceUrl);
    const application = safeSource(opportunity.applicationUrl);
    const date = opportunity.deadline && !Number.isNaN(Date.parse(opportunity.deadline))
      ? new Date(opportunity.deadline).toLocaleDateString()
      : "No fixed date listed";
    const verification = statusLabel(opportunity.verificationStatus || "unverified");
    const sourceHealth = statusLabel(opportunity.sourceHealthStatus || "not monitored");
    const checkedAt = opportunity.lastSourceCheckAt && !Number.isNaN(Date.parse(opportunity.lastSourceCheckAt))
      ? new Date(opportunity.lastSourceCheckAt).toLocaleDateString()
      : "Not checked";
    return `<article class="card">
      <div class="tag">${escapeHtml(statusLabel(opportunity.status))}</div>
      <div class="meta">
        <span>Verification: ${escapeHtml(verification)}</span>
        <span>Source: ${escapeHtml(sourceHealth)}</span>
      </div>
      <h3>${escapeHtml(opportunity.name)}</h3>
      <div class="funder">${escapeHtml(opportunity.funder)}</div>
      <p class="summary">${escapeHtml(opportunity.summary || opportunity.sourceNote || "Programme summary not yet available.")}</p>
      ${opportunity.summary && opportunity.sourceNote ? `<p class="source-note">${escapeHtml(opportunity.sourceNote)}</p>` : ""}
      <div class="meta">
        <span>${money(opportunity.minGrantEur)} – ${money(opportunity.maxGrantEur)}</span>
        <span>${escapeHtml(date)}</span>
        <span>Source checked: ${escapeHtml(checkedAt)}</span>
      </div>
      ${source
        ? `<a href="${escapeHtml(source)}" target="_blank" rel="noopener noreferrer">Official source ↗</a>`
        : "<span class='tag'>Source requires review</span>"}
      ${application
        ? `<a href="${escapeHtml(application)}" target="_blank" rel="noopener noreferrer">Application page ↗</a>`
        : ""}
    </article>`;
  }).join("") || "<p>No matching opportunities. Try a broader search.</p>";
}

async function loadOpportunities(query = search.value, offset = 0) {
  const sequence = ++requestSequence;
  currentOffset = Math.max(0, offset);
  searchController?.abort();
  searchController = new AbortController();
  cards.textContent = "Loading opportunities…";

  const params = new URLSearchParams({ limit: String(pageSize), offset: String(currentOffset) });
  if (query.trim()) params.set("q", query.trim());
  const verification = document.querySelector("#verificationFilter").value;
  const sourceHealth = document.querySelector("#sourceHealthFilter").value;
  const applicantType = document.querySelector("#applicantFilter").value;
  const sort = document.querySelector("#sortFilter").value;
  const deadlineFrom = document.querySelector("#deadlineFromFilter").value;
  const deadlineTo = document.querySelector("#deadlineToFilter").value;
  if (verification) params.set("verification", verification);
  if (sourceHealth) params.set("sourceHealth", sourceHealth);
  if (applicantType) params.set("applicantType", applicantType);
  if (sort) params.set("sort", sort);
  if (deadlineFrom) params.set("deadlineFrom", deadlineFrom);
  if (deadlineTo) params.set("deadlineTo", deadlineTo);

  try {
    const response = await fetch(`/api/opportunities?${params}`, {
      headers: { accept: "application/json" },
      signal: searchController.signal
    });
    if (!response.ok) throw new Error("Opportunity search is unavailable");
    const payload = await response.json();
    if (sequence !== requestSequence) return;
    count.textContent = payload.count;
    render(payload.data);
    const start = payload.count === 0 ? 0 : payload.offset + 1;
    const end = Math.min(payload.offset + payload.data.length, payload.count);
    document.querySelector("#pageStatus").textContent = payload.count ? `${start}–${end} of ${payload.count}` : "No results";
    document.querySelector("#previousPage").disabled = payload.offset === 0;
    document.querySelector("#nextPage").disabled = !payload.hasMore;
  } catch (error) {
    if (error.name === "AbortError" || sequence !== requestSequence) return;
    cards.textContent = "Could not load opportunities. Please retry later.";
  }
}

loadOpportunities();
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadOpportunities(search.value, 0), 250);
});
for (const filter of ["#verificationFilter", "#sourceHealthFilter", "#applicantFilter", "#sortFilter", "#deadlineFromFilter", "#deadlineToFilter"]) {
  document.querySelector(filter).addEventListener("change", () => loadOpportunities(search.value, 0));
}
document.querySelector("#previousPage").addEventListener("click", () =>
  loadOpportunities(search.value, Math.max(0, currentOffset - pageSize))
);
document.querySelector("#nextPage").addEventListener("click", () =>
  loadOpportunities(search.value, currentOffset + pageSize)
);

document.querySelector("#matchForm").addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const evidence = String(form.get("evidence") || "")
    .split(/\r?\n/)
    .map(value => value.trim())
    .filter(Boolean)
    .map(reference => ({ type: "project_evidence", reference }));
  const project = {
    themes: String(form.get("themes") || "").split(",").map(value => value.trim()).filter(Boolean),
    applicantType: form.get("applicantType"),
    openSource: form.get("openSource") === "on",
    licenseSpdx: form.get("licenseSpdx"),
    evidence
  };
  const output = document.querySelector("#results");
  output.textContent = "Calculating…";
  try {
    const response = await fetch("/api/match", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(project)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Unable to calculate match");
    output.innerHTML = payload.data.map(row => `<div class="result">
      <b>${escapeHtml(row.opportunity.name)} — ${row.match.score}/100</b><br>
      ${escapeHtml(row.match.label)}<br>
      ${row.match.reasons.map(reason =>
        `${escapeHtml(reason.criterion)}: ${reason.points}/${reason.max}`
      ).join(" · ")}<br>
      <small>Review: ${escapeHtml(row.match.blockers.join(", "))}</small>
    </div>`).join("") + `<p>${escapeHtml(payload.data[0]?.match.disclaimer || "No opportunities available.")}</p>`;
  } catch (error) {
    output.textContent = `Matching unavailable: ${error.message}`;
  }
});
