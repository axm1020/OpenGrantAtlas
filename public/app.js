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


// Tenant-scoped exchange workspace. Credentials are held only in this page's memory.
const exchangeSession = { token: null, organizationId: null, resource: "needs" };
const exchangeViews = Object.freeze({
  needs: { title: "My unfunded needs", path: "/api/needs?limit=50" },
  shared: { title: "Consent-authorized shared needs", path: "/api/shared-needs?limit=50" },
  candidates: { title: "Opportunity formation candidates", path: "/api/opportunity-candidates?limit=50" },
  partners: { title: "Verified discoverable partners", path: "/api/partners/discoverable?limit=50" },
  funders: { title: "Funder engagement ledger", path: "/api/funder-engagements?limit=50" },
  commitments: { title: "Funding commitment ledger", path: "/api/funding-commitments?limit=50" },
  insights: { title: "Privacy-preserving network insights", path: "/api/network/insights" },
  capacity: { title: "Time-bounded partner capacity declarations", path: "/api/partner-capacity?limit=50" },
  reservations: { title: "Bilateral capacity reservation ledger", path: "/api/partner-capacity-reservations?limit=50" },
  execution: { title: "Coalition execution workspaces", path: "/api/coalition-execution-workspaces" }
});
const exchangeConnectForm = document.querySelector("#exchangeConnect");
const exchangeControls = document.querySelector("#exchangeControls");
const exchangeData = document.querySelector("#exchangeData");
const exchangeStatus = document.querySelector("#exchangeConnectionStatus");
const exchangeViewTitle = document.querySelector("#exchangeViewTitle");
const exchangeNeedForm = document.querySelector("#exchangeNeedForm");

function createIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  if (!globalThis.crypto?.getRandomValues) throw new Error("A secure browser context is required to submit changes.");
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function exchangeRequest(path, { method = "GET", body, idempotency = false } = {}) {
  if (!exchangeSession.token || !exchangeSession.organizationId) throw new Error("Connect an organization workspace first.");
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${exchangeSession.token}`,
    "x-organization-id": exchangeSession.organizationId
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (idempotency) headers["idempotency-key"] = createIdempotencyKey();
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const raw = await response.text();
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; }
  catch { payload = { message: raw.slice(0, 500) }; }
  if (!response.ok) {
    const detail = payload.details ? ` — ${JSON.stringify(payload.details)}` : "";
    throw new Error(`${payload.error || payload.message || `Request failed (${response.status})`}${detail}`);
  }
  return payload;
}

async function loadExchangeResource(resource = exchangeSession.resource) {
  const view = exchangeViews[resource];
  if (!view) return;
  exchangeSession.resource = resource;
  exchangeViewTitle.textContent = view.title;
  exchangeData.textContent = "Loading organization data…";
  document.querySelectorAll("[data-exchange-resource]").forEach(button => {
    const active = button.dataset.exchangeResource === resource;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  try {
    const payload = await exchangeRequest(view.path);
    exchangeData.textContent = JSON.stringify(payload, null, 2);
  } catch (error) {
    exchangeData.textContent = `Unable to load this view. ${error.message}`;
  }
}

exchangeConnectForm?.addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(exchangeConnectForm);
  const token = String(form.get("token") || "").trim().replace(/^Bearer\s+/i, "");
  const organizationId = String(form.get("organizationId") || "").trim();
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!token || !uuidPattern.test(organizationId)) {
    exchangeStatus.textContent = "Enter a valid OIDC access token and organization UUID.";
    return;
  }
  const button = document.querySelector("#exchangeConnectButton");
  button.disabled = true;
  exchangeStatus.textContent = "Verifying organization access…";
  exchangeSession.token = token;
  exchangeSession.organizationId = organizationId;
  exchangeConnectForm.elements.token.value = "";
  try {
    await exchangeRequest("/api/needs?limit=1");
    exchangeControls.hidden = false;
    document.querySelector("#exchangeOrganizationLabel").textContent = `Organization ${organizationId}`;
    exchangeStatus.textContent = "Connected. Tenant data is requested through the authenticated API.";
    await loadExchangeResource("needs");
  } catch (error) {
    exchangeSession.token = null;
    exchangeSession.organizationId = null;
    exchangeControls.hidden = true;
    exchangeStatus.textContent = `Connection failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("[data-exchange-resource]").forEach(button => {
  button.addEventListener("click", () => loadExchangeResource(button.dataset.exchangeResource));
});
document.querySelector("#exchangeRefresh")?.addEventListener("click", () => loadExchangeResource());
document.querySelector("#exchangeDisconnect")?.addEventListener("click", () => {
  exchangeSession.token = null;
  exchangeSession.organizationId = null;
  exchangeControls.hidden = true;
  exchangeConnectForm.reset();
  exchangeStatus.textContent = "Disconnected. The in-memory access token has been cleared.";
  exchangeData.textContent = "Connect to load organization data.";
});

exchangeNeedForm?.addEventListener("submit", async event => {
  event.preventDefault();
  const status = document.querySelector("#exchangeNeedStatus");
  const submit = document.querySelector("#exchangeNeedSubmit");
  const form = new FormData(exchangeNeedForm);
  const sourceUrl = String(form.get("sourceUrl") || "").trim();
  const contentHash = String(form.get("contentHash") || "").trim().toLowerCase();
  const evidence = [];
  if (sourceUrl || contentHash) {
    let parsedSource;
    try { parsedSource = new URL(sourceUrl); } catch { parsedSource = null; }
    if (!parsedSource || parsedSource.protocol !== "https:" || !/^[a-f0-9]{64}$/.test(contentHash)) {
      status.textContent = "Evidence requires an HTTPS source URL and a 64-character SHA-256 content hash. Leave both blank to submit without evidence.";
      return;
    }
    evidence.push({
      sourceUrl: parsedSource.href,
      contentHash,
      sourceType: String(form.get("sourceType") || "official"),
      observedAt: new Date().toISOString()
    });
  }
  const geographies = String(form.get("geographies") || "").split(",").map(value => value.trim().toUpperCase()).filter(Boolean);
  const requestedCapabilities = String(form.get("requestedCapabilities") || "").split(",").map(value => value.trim()).filter(Boolean);
  const beneficiaryRaw = String(form.get("beneficiaryEstimate") || "").trim();
  const need = {
    title: String(form.get("title") || "").trim(),
    problemStatement: String(form.get("problemStatement") || "").trim(),
    category: String(form.get("category") || "other"),
    geographies,
    requestedCapabilities,
    urgency: Number(form.get("urgency") || 3),
    beneficiaryEstimate: beneficiaryRaw ? Number(beneficiaryRaw) : null,
    evidence,
    sharingScope: "private"
  };
  submit.disabled = true;
  status.textContent = "Submitting a private need…";
  try {
    await exchangeRequest("/api/needs", { method: "POST", body: need, idempotency: true });
    status.textContent = "Need submitted. Evidence is pending independent review; the record remains private.";
    exchangeNeedForm.reset();
    await loadExchangeResource("needs");
  } catch (error) {
    status.textContent = `Submission failed: ${error.message}`;
  } finally {
    submit.disabled = false;
  }
});


// Capacity declarations and bilateral partner invitations use the published tenant API contracts.
const capacityForm = document.querySelector("#capacityForm");
capacityForm?.addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(capacityForm);
  const status = document.querySelector("#capacityStatus");
  const submit = capacityForm.querySelector('button[type="submit"]');
  const start = new Date(String(form.get("windowStart") || ""));
  const end = new Date(String(form.get("windowEnd") || ""));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
    status.textContent = "Choose a valid time window with an end after its start.";
    return;
  }
  const declaration = {
    capability: String(form.get("capability") || "").trim(),
    sector: String(form.get("sector") || "").trim(),
    geography: String(form.get("geography") || "").trim().toUpperCase(),
    capacityQuantity: Number(form.get("capacityQuantity")),
    capacityUnit: String(form.get("capacityUnit") || "").trim(),
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    shareWithNetwork: form.get("shareWithNetwork") === "on"
  };
  submit.disabled = true;
  status.textContent = "Recording capacity declaration…";
  try {
    await exchangeRequest("/api/partner-capacity", { method: "POST", body: declaration, idempotency: true });
    status.textContent = "Capacity declaration recorded. It is not a reservation or allocation.";
    capacityForm.reset();
    await loadExchangeResource("capacity");
  } catch (error) {
    status.textContent = `Could not record capacity: ${error.message}`;
  } finally { submit.disabled = false; }
});

async function refreshPartnerInvitations() {
  const output = document.querySelector("#invitationData");
  if (!output) return;
  output.textContent = "Loading invitation inbox…";
  try {
    const payload = await exchangeRequest("/api/partner-invitations?limit=50");
    output.textContent = JSON.stringify(payload, null, 2);
  } catch (error) { output.textContent = `Unable to load invitations. ${error.message}`; }
}
document.querySelector("#refreshInvitations")?.addEventListener("click", refreshPartnerInvitations);

document.querySelector("#invitationCreateForm")?.addEventListener("submit", async event => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const status = document.querySelector("#invitationCreateStatus");
  const submit = formElement.querySelector('button[type="submit"]');
  let scopeSnapshot;
  try {
    scopeSnapshot = JSON.parse(String(form.get("scopeSnapshot") || ""));
    if (!scopeSnapshot || Array.isArray(scopeSnapshot) || typeof scopeSnapshot !== "object") throw new Error();
  } catch {
    status.textContent = "Scope snapshot must be a valid JSON object.";
    return;
  }
  const expiry = new Date(String(form.get("expiresAt") || ""));
  if (!Number.isFinite(expiry.getTime()) || expiry <= new Date()) {
    status.textContent = "Invitation expiry must be a future date and time.";
    return;
  }
  const conflictReview = String(form.get("conflictReview"));
  const mitigationPlan = String(form.get("mitigationPlan") || "").trim();
  if (conflictReview === "mitigated" && mitigationPlan.length < 20) {
    status.textContent = "A mitigation plan of at least 20 characters is required.";
    return;
  }
  const body = {
    partnerOrganizationId: String(form.get("partnerOrganizationId") || "").trim(),
    scopeSnapshot,
    dueDiligenceSnapshot: {
      conflictReview,
      ...(conflictReview === "mitigated" ? { mitigationPlan } : {})
    },
    message: String(form.get("message") || "").trim(),
    expiresAt: expiry.toISOString()
  };
  const candidateId = String(form.get("candidateId") || "").trim();
  submit.disabled = true;
  status.textContent = "Creating candidate-bound invitation…";
  try {
    await exchangeRequest(`/api/opportunity-candidates/${encodeURIComponent(candidateId)}/partner-invitations`, {
      method: "POST", body, idempotency: true
    });
    status.textContent = "Invitation recorded in the partner's authenticated inbox. No external message was sent.";
    formElement.reset();
    await refreshPartnerInvitations();
  } catch (error) { status.textContent = `Invitation failed: ${error.message}`; }
  finally { submit.disabled = false; }
});

document.querySelector("#invitationRespondForm")?.addEventListener("submit", async event => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const status = document.querySelector("#invitationRespondStatus");
  const action = String(form.get("action"));
  const conflictStatus = String(form.get("conflictStatus"));
  const mitigationPlan = String(form.get("mitigationPlan") || "").trim();
  const reason = String(form.get("reason") || "").trim();
  if (action === "accepted" && conflictStatus === "mitigated" && mitigationPlan.length < 20) {
    status.textContent = "A mitigation plan of at least 20 characters is required.";
    return;
  }
  if (action === "declined" && reason.length < 3) {
    status.textContent = "Provide a reason of at least 3 characters when declining.";
    return;
  }
  const body = {
    action,
    ...(action === "accepted" ? {
      conflictStatus,
      ...(conflictStatus === "mitigated" ? { mitigationPlan } : {})
    } : { reason })
  };
  const invitationId = String(form.get("invitationId") || "").trim();
  const submit = formElement.querySelector('button[type="submit"]');
  submit.disabled = true;
  status.textContent = "Submitting invitation response…";
  try {
    await exchangeRequest(`/api/partner-invitations/${encodeURIComponent(invitationId)}/respond`, {
      method: "POST", body, idempotency: true
    });
    status.textContent = "Partner response recorded in the immutable invitation history.";
    await refreshPartnerInvitations();
  } catch (error) { status.textContent = `Response failed: ${error.message}`; }
  finally { submit.disabled = false; }
});

document.querySelector("#invitationConfirmForm")?.addEventListener("submit", async event => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const status = document.querySelector("#invitationConfirmStatus");
  const invitationId = String(form.get("invitationId") || "").trim();
  const reason = String(form.get("reason") || "").trim();
  const submit = formElement.querySelector('button[type="submit"]');
  submit.disabled = true;
  status.textContent = "Confirming bilateral acceptance…";
  try {
    await exchangeRequest(`/api/partner-invitations/${encodeURIComponent(invitationId)}/confirm`, {
      method: "POST", body: reason ? { reason } : {}, idempotency: true
    });
    status.textContent = "Bilateral acceptance confirmed. This does not create a legal contract or start delivery.";
    await refreshPartnerInvitations();
  } catch (error) { status.textContent = `Confirmation failed: ${error.message}`; }
  finally { submit.disabled = false; }
});


// Candidate approvals and bilateral scope negotiation are explicit, revision-bound workflows.
function parseJsonObject(value, label) {
  let parsed;
  try { parsed = JSON.parse(String(value || "")); } catch { throw new Error(label + " must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(label + " must be a JSON object.");
  return parsed;
}
function bindWorkflowForm(id, handler) {
  document.querySelector("#" + id)?.addEventListener("submit", async event => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const status = document.querySelector("#" + id.replace("Form", "Status"));
    const submit = formElement.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await handler(form, status);
    } catch (error) {
      status.textContent = error.message || "The requested workflow action failed.";
    } finally {
      submit.disabled = false;
    }
  });
}
bindWorkflowForm("candidateApprovalForm", async (form, status) => {
  const candidateId = String(form.get("candidateId") || "").trim();
  const ownerId = String(form.get("candidateOwnerOrganizationId") || "").trim();
  const version = Number(form.get("version"));
  const snapshotSha256 = String(form.get("snapshotSha256") || "").trim().toLowerCase();
  const action = String(form.get("action"));
  if (!Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9]{64}$/.test(snapshotSha256)) throw new Error("Enter a valid revision version and 64-character SHA-256 snapshot hash.");
  await exchangeRequest(`/api/opportunity-candidates/${encodeURIComponent(candidateId)}/approvals`, {
    method: "POST", body: { candidateOwnerOrganizationId: ownerId, version, snapshotSha256, action }, idempotency: true
  });
  status.textContent = action === "approved" ? "Originator approval recorded against this exact immutable revision." : "Approval revocation recorded.";
  await loadExchangeResource("candidates");
});
bindWorkflowForm("scopeProposalForm", async (form, status) => {
  const invitationId = String(form.get("invitationId") || "").trim();
  const scopeSnapshot = parseJsonObject(form.get("scopeSnapshot"), "Scope snapshot");
  const rationale = String(form.get("rationale") || "").trim();
  const expiresAt = new Date(String(form.get("expiresAt") || ""));
  if (rationale.length < 20 || !Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) throw new Error("Provide a rationale of at least 20 characters and a future expiry.");
  await exchangeRequest(`/api/partner-invitations/${encodeURIComponent(invitationId)}/scope-proposals`, {
    method: "POST", body: { scopeSnapshot, rationale, expiresAt: expiresAt.toISOString() }, idempotency: true
  });
  status.textContent = "Scope proposal submitted and stored in the invitation's auditable negotiation history.";
  await refreshPartnerInvitations();
});
bindWorkflowForm("scopeTransitionForm", async (form, status) => {
  const proposalId = String(form.get("proposalId") || "").trim();
  const action = String(form.get("action"));
  const reason = String(form.get("reason") || "").trim();
  const conflictStatus = String(form.get("conflictStatus"));
  const mitigationPlan = String(form.get("mitigationPlan") || "").trim();
  if (action === "accept" && conflictStatus === "mitigated" && mitigationPlan.length < 20) throw new Error("A mitigation plan of at least 20 characters is required.");
  if (action === "counter" && reason.length < 20) throw new Error("A counter-proposal requires at least 20 characters of rationale.");
  const body = { ...(reason ? { reason } : {}), ...(action === "accept" ? { conflictStatus, ...(conflictStatus === "mitigated" ? { mitigationPlan } : {}) } : {}) };
  await exchangeRequest(`/api/partner-scope-proposals/${encodeURIComponent(proposalId)}/${action}`, {
    method: "POST", body, idempotency: true
  });
  status.textContent = "Scope proposal lifecycle event recorded. Party permissions and negotiation preconditions were enforced by the API.";
  await refreshPartnerInvitations();
});
bindWorkflowForm("scopeAgreementForm", async (form, status) => {
  const invitationId = String(form.get("invitationId") || "").trim();
  const proposalId = String(form.get("proposalId") || "").trim();
  await exchangeRequest(`/api/partner-invitations/${encodeURIComponent(invitationId)}/scope-agreement`, {
    method: "POST", body: { proposalId }, idempotency: true
  });
  status.textContent = "Scope agreement created from the accepted proposal. Each party must still record its own approval.";
  await refreshPartnerInvitations();
});
bindWorkflowForm("scopeAgreementTransitionForm", async (form, status) => {
  const agreementId = String(form.get("agreementId") || "").trim();
  const action = String(form.get("action"));
  const reason = String(form.get("reason") || "").trim();
  await exchangeRequest(`/api/scope-agreements/${encodeURIComponent(agreementId)}/${action}`, {
    method: "POST", body: reason ? { reason } : {}, idempotency: true
  });
  status.textContent = "Scope agreement lifecycle event recorded.";
  await refreshPartnerInvitations();
});


// Candidate formation is sourced exclusively from consent-authorized shared-need records.
bindWorkflowForm("candidateCreateForm", async (form, status) => {
  const title = String(form.get("title") || "").trim();
  const sourceNeedIds = String(form.get("sourceNeedIds") || "").split(/[\\s,]+/).map(value => value.trim()).filter(Boolean);
  const concept = parseJsonObject(form.get("concept"), "Opportunity concept");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (title.length < 8 || sourceNeedIds.length < 2 || sourceNeedIds.length > 30 || sourceNeedIds.some(id => !uuid.test(id)) || new Set(sourceNeedIds.map(id => id.toLowerCase())).size !== sourceNeedIds.length) {
    throw new Error("Enter a title and 2–30 unique valid source-need UUIDs.");
  }
  await exchangeRequest("/api/opportunity-candidates", {
    method: "POST", body: { title, concept, sourceNeedIds }, idempotency: true
  });
  status.textContent = "Opportunity candidate created as a versioned concept. Originator approval is still required before partner engagement.";
  document.querySelector("#candidateCreateForm").reset();
  await loadExchangeResource("candidates");
});
bindWorkflowForm("candidateRevisionForm", async (form, status) => {
  const candidateId = String(form.get("candidateId") || "").trim();
  const expectedVersion = Number(form.get("expectedVersion"));
  const title = String(form.get("title") || "").trim();
  const concept = parseJsonObject(form.get("concept"), "Revised concept");
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || title.length < 8) throw new Error("Provide a valid expected version and title.");
  await exchangeRequest(`/api/opportunity-candidates/${encodeURIComponent(candidateId)}/revisions`, {
    method: "POST", body: { expectedVersion, title, concept }, idempotency: true
  });
  status.textContent = "New candidate revision recorded. Previous revision approvals do not automatically authorize this version.";
  await loadExchangeResource("candidates");
});


bindWorkflowForm("capacityReservationCreateForm", async (form, status) => {
  const declarationId = String(form.get("declarationId") || "").trim();
  const providerOrganizationId = String(form.get("providerOrganizationId") || "").trim();
  const quantity = Number(form.get("quantity"));
  const capacityUnit = String(form.get("capacityUnit") || "").trim();
  const windowStart = new Date(String(form.get("windowStart") || ""));
  const windowEnd = new Date(String(form.get("windowEnd") || ""));
  const expiresAt = new Date(String(form.get("expiresAt") || ""));
  const now = new Date();
  if (!Number.isFinite(quantity) || quantity <= 0 || !capacityUnit
    || !Number.isFinite(windowStart.getTime()) || windowStart <= now
    || !Number.isFinite(windowEnd.getTime()) || windowEnd <= windowStart
    || !Number.isFinite(expiresAt.getTime()) || expiresAt <= now
    || expiresAt.getTime() > now.getTime() + 14 * 86400000) {
    throw new Error("Enter a positive quantity, future reservation window and hold expiry within 14 days.");
  }
  await exchangeRequest("/api/partner-capacity-reservations", {
    method: "POST",
    body: { declarationId, providerOrganizationId, quantity, capacityUnit,
      windowStart: windowStart.toISOString(), windowEnd: windowEnd.toISOString(),
      expiresAt: expiresAt.toISOString() },
    idempotency: true
  });
  status.textContent = "Reservation request recorded as a temporary hold. Provider approval and requester confirmation are still required.";
  document.querySelector("#capacityReservationCreateForm").reset();
  await loadExchangeResource("reservations");
});
bindWorkflowForm("capacityReservationTransitionForm", async (form, status) => {
  const reservationId = String(form.get("reservationId") || "").trim();
  const action = String(form.get("action") || "");
  const reason = String(form.get("reason") || "").trim();
  if (["decline", "release", "expire"].includes(action) && reason.length < 3) {
    throw new Error("Provide a reason of at least 3 characters for this action.");
  }
  await exchangeRequest(`/api/partner-capacity-reservations/${encodeURIComponent(reservationId)}/${action}`, {
    method: "POST", body: reason ? { reason } : {}, idempotency: true
  });
  status.textContent = "Reservation lifecycle event recorded. Party permissions and state transitions were checked by the server.";
  await loadExchangeResource("reservations");
});
bindWorkflowForm("capacityWithdrawForm", async (form, status) => {
  const declarationId = String(form.get("declarationId") || "").trim();
  const reason = String(form.get("reason") || "").trim();
  if (reason.length < 3) throw new Error("Provide a withdrawal reason of at least 3 characters.");
  await exchangeRequest(`/api/partner-capacity/${encodeURIComponent(declarationId)}/withdraw`, {
    method: "POST", body: { reason }, idempotency: true
  });
  status.textContent = "Capacity withdrawal recorded. The original declaration remains in the immutable history.";
  document.querySelector("#capacityWithdrawForm").reset();
  await loadExchangeResource("capacity");
});


// Coalition execution forms call the existing agreement-bound, tenant-scoped APIs.
const executionData = document.querySelector("#executionData");
async function refreshExecutionWorkspaces() {
  if (!executionData) return;
  executionData.textContent = "Loading approved execution workspaces…";
  try {
    const payload = await exchangeRequest("/api/coalition-execution-workspaces");
    executionData.textContent = JSON.stringify(payload, null, 2);
    if (exchangeSession.resource === "execution") exchangeData.textContent = executionData.textContent;
  } catch (error) {
    executionData.textContent = `Unable to load execution workspaces. ${error.message}`;
  }
}
document.querySelector("#refreshExecution")?.addEventListener("click", refreshExecutionWorkspaces);

bindWorkflowForm("executionReadForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  const [milestones, evidence, independentVerifications] = await Promise.all([
    exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/milestones`),
    exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/evidence`),
    exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/independent-verifications`)
  ]);
  document.querySelector("#executionDetailData").textContent = JSON.stringify({ milestones, evidence, independentVerifications }, null, 2);
  status.textContent = "Workspace milestones, evidence and independent verification decisions loaded.";
});
bindWorkflowForm("executionMilestoneForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  let acceptanceCriteria;
  try { acceptanceCriteria = JSON.parse(String(form.get("acceptanceCriteria") || "[]")); }
  catch { throw new Error("Acceptance criteria must be a valid JSON array."); }
  if (!Array.isArray(acceptanceCriteria) || acceptanceCriteria.length < 1 || acceptanceCriteria.length > 30
    || acceptanceCriteria.some(value => typeof value !== "string" || value.trim().length < 3 || value.length > 500)) {
    throw new Error("Provide 1–30 acceptance criteria, each a meaningful text value.");
  }
  const targetDate = String(form.get("targetDate") || "");
  const created = await exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/milestones`, {
    method: "POST",
    body: { title: String(form.get("title") || "").trim(), description: String(form.get("description") || "").trim(),
      responsibleOrganizationId: String(form.get("responsibleOrganizationId") || "").trim(),
      targetDate: targetDate || null, acceptanceCriteria },
    idempotency: true
  });
  status.textContent = `Milestone created: ${created.data?.id || created.id || "recorded"}.`;
  document.querySelector("#executionMilestoneForm").reset();
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionMilestoneTransitionForm", async (form, status) => {
  const milestoneId = String(form.get("milestoneId") || "").trim();
  const action = String(form.get("action") || "");
  const note = String(form.get("note") || "").trim();
  await exchangeRequest(`/api/coalition-execution-milestones/${encodeURIComponent(milestoneId)}/${action}`, {
    method: "POST", body: note ? { note } : {}, idempotency: true
  });
  status.textContent = "Milestone lifecycle event recorded; the server enforced state and party permissions.";
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionEvidenceForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  const contentSha256 = String(form.get("contentSha256") || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(contentSha256)) throw new Error("Provide a valid SHA-256 digest.");
  const metricSnapshot = parseJsonObject(form.get("metricSnapshot"), "Metric snapshot");
  const milestoneId = String(form.get("milestoneId") || "").trim();
  const submitted = await exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/evidence`, {
    method: "POST", body: { milestoneId: milestoneId || null,
      evidenceType: String(form.get("evidenceType") || "").trim(),
      title: String(form.get("title") || "").trim(),
      description: String(form.get("description") || "").trim(),
      sourceUrl: String(form.get("sourceUrl") || "").trim(), contentSha256, metricSnapshot },
    idempotency: true
  });
  status.textContent = `Evidence reference submitted: ${submitted.data?.id || submitted.id || "recorded"}. The underlying file remains external and requires separate secure storage and review.`;
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionOutcomeForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  const value = Number(form.get("value"));
  if (!Number.isFinite(value)) throw new Error("Outcome value must be numeric.");
  const optionalNumber = name => {
    const raw = String(form.get(name) || "").trim();
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`${name} must be numeric.`);
    return parsed;
  };
  const reported = await exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/outcomes`, {
    method: "POST", body: { evidenceId: String(form.get("evidenceId") || "").trim(),
      metricCode: String(form.get("metricCode") || "").trim(),
      metricName: String(form.get("metricName") || "").trim(), value,
      unit: String(form.get("unit") || "").trim(), baselineValue: optionalNumber("baselineValue"),
      targetValue: optionalNumber("targetValue"),
      measurementMethod: String(form.get("measurementMethod") || "").trim(),
      measurementPeriodStart: String(form.get("measurementPeriodStart") || ""),
      measurementPeriodEnd: String(form.get("measurementPeriodEnd") || "") },
    idempotency: true
  });
  status.textContent = `Outcome observation reported: ${reported.data?.id || reported.id || "recorded"}. It is not an independent verification.`;
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionEvidenceReviewForm", async (form, status) => {
  const evidenceId = String(form.get("evidenceId") || "").trim();
  await exchangeRequest(`/api/coalition-execution-evidence/${encodeURIComponent(evidenceId)}/review`, {
    method: "POST", body: { decision: String(form.get("decision")), reason: String(form.get("reason") || "").trim() },
    idempotency: true
  });
  status.textContent = "Evidence review decision recorded in the immutable review ledger.";
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionEvaluatorAuthorizationForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  const conflictDisclosure = parseJsonObject(form.get("conflictDisclosure"), "Conflict disclosure");
  const authorization = await exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/evaluator-authorizations`, {
    method: "POST", body: { evaluatorOrganizationId: String(form.get("evaluatorOrganizationId") || "").trim(),
      action: String(form.get("action")), independenceDeclaration: String(form.get("independenceDeclaration") || "").trim(),
      conflictDisclosure }, idempotency: true
  });
  const appointmentDigest = authorization.data?.appointment_snapshot_sha256 || authorization.data?.appointmentSnapshotSha256 || "";
  status.textContent = `Evaluator authorization event recorded. Appointment snapshot SHA-256: ${appointmentDigest || "returned by the API"}. Use this exact digest for independent verification.`;
  await refreshExecutionWorkspaces();
});
bindWorkflowForm("executionIndependentVerificationForm", async (form, status) => {
  const workspaceId = String(form.get("workspaceId") || "").trim();
  const evidenceSha256 = String(form.get("evidenceSha256") || "").trim().toLowerCase();
  const appointmentSnapshotSha256 = String(form.get("appointmentSnapshotSha256") || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(evidenceSha256) || !/^[a-f0-9]{64}$/.test(appointmentSnapshotSha256)) {
    throw new Error("Both evidence and evaluator appointment snapshot digests must be valid SHA-256 values.");
  }
  const verification = await exchangeRequest(`/api/coalition-execution-workspaces/${encodeURIComponent(workspaceId)}/independent-verifications`, {
    method: "POST", body: { outcomeId: String(form.get("outcomeId") || "").trim(),
      evidenceId: String(form.get("evidenceId") || "").trim(),
      decision: String(form.get("decision")), evidenceSha256, appointmentSnapshotSha256 },
    idempotency: true
  });
  status.textContent = `Independent verification recorded: ${verification.data?.id || verification.id || "recorded"}.`;
  await refreshExecutionWorkspaces();
});
