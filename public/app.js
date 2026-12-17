const cards = document.querySelector("#cards");
const search = document.querySelector("#search");
const count = document.querySelector("#count");
let opportunities = [];
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const safeSource = value => { try { const u = new URL(value); return u.protocol === "https:" ? u.href : null; } catch { return null; } };
const money = n => n == null ? "Amount varies" : `€${Number(n).toLocaleString("en-US")}`;
const statusLabel = value => String(value || "unverified").replaceAll("_", " ");
function render(list) {
  cards.innerHTML = list.map(o => {
    const source = safeSource(o.sourceUrl);
    const date = o.deadline && !Number.isNaN(Date.parse(o.deadline)) ? new Date(o.deadline).toLocaleDateString() : "No fixed date listed";
    return `<article class="card"><div class="tag">${escapeHtml(statusLabel(o.status))}</div><h3>${escapeHtml(o.name)}</h3><div class="funder">${escapeHtml(o.funder)}</div><p>${escapeHtml(o.sourceNote)}</p><div class="meta"><span>${money(o.minGrantEur)} – ${money(o.maxGrantEur)}</span><span>${escapeHtml(date)}</span></div>${source ? `<a href="${escapeHtml(source)}" target="_blank" rel="noopener noreferrer">Official source ↗</a>` : "<span class='tag'>Source requires review</span>"}</article>`;
  }).join("") || "<p>No matching opportunities. Try a broader search.</p>";
}
function filter() { const q = search.value.trim().toLowerCase(); render(opportunities.filter(o => [o.name,o.funder,...(o.themes || [])].join(" ").toLowerCase().includes(q))); }
try {
  const response = await fetch("/api/opportunities", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("Request failed");
  const payload = await response.json();
  opportunities = payload.data;
  count.textContent = payload.count;
  filter();
} catch { cards.textContent = "Could not load opportunities. Please retry later."; }
search.addEventListener("input", filter);
document.querySelector("#matchForm").addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const evidence = String(form.get("evidence") || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean).map(reference => ({ type: "project_evidence", reference }));
  const project = {
    themes: String(form.get("themes") || "").split(",").map(x => x.trim()).filter(Boolean),
    applicantType: form.get("applicantType"),
    openSource: form.get("openSource") === "on",
    licenseSpdx: form.get("licenseSpdx"),
    evidence
  };
  const output = document.querySelector("#results");
  output.textContent = "Calculating…";
  try {
    const response = await fetch("/api/match", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(project) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Unable to calculate match");
    output.innerHTML = payload.data.map(row => `<div class="result"><b>${escapeHtml(row.opportunity.name)} — ${row.match.score}/100</b><br>${escapeHtml(row.match.label)}<br>${row.match.reasons.map(reason => `${escapeHtml(reason.criterion)}: ${reason.points}/${reason.max}`).join(" · ")}<br><small>Review: ${escapeHtml(row.match.blockers.join(", "))}</small></div>`).join("") + `<p>${escapeHtml(payload.data[0]?.match.disclaimer || "No opportunities available.")}</p>`;
  } catch (error) { output.textContent = `Matching unavailable: ${error.message}`; }
});