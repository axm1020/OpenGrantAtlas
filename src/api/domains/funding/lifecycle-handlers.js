import { queryInteger, send } from "../../http.js";

export async function handleFundingLifecycle({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson
}) {
  const respond = (...args) => { send(...args); return true; };
        if (url.pathname === "/api/funder-engagements" && req.method === "GET") {
          const page = await postgresStore.listFunderEngagements(principal.subject, organizationId, {
            limit: queryInteger(url.searchParams.get("limit"), 50, 1, 100),
            offset: queryInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
          });
          return respond(res, 200, { ...page, requestId });
        }
        if (url.pathname === "/api/funder-engagements" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 4_096);
          const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !uuid.test(body.candidateOwnerOrganizationId || "") || !uuid.test(body.candidateId || "")
            || !Number.isSafeInteger(body.candidateVersion) || body.candidateVersion < 1
            || typeof body.candidateSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.candidateSnapshotSha256)) {
            return respond(res, 422, { error: "invalid_funder_engagement", requestId });
          }
          const data = await postgresStore.createFunderEngagement(principal.subject, organizationId, body, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const funderEngagementTransition = url.pathname.match(/^\/api\/funder-engagements\/([0-9a-f-]{36})\/(withdraw-interest|request-due-diligence|submit-due-diligence|issue-indicative-terms|close)$/i);
        if (funderEngagementTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 16_384);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.length > 2_000))
            || (body.details !== undefined && (!body.details || typeof body.details !== "object" || Array.isArray(body.details)))) {
            return respond(res, 422, { error: "invalid_funder_engagement_transition", requestId });
          }
          const action = ({
            "withdraw-interest": "interest_withdrawn",
            "request-due-diligence": "due_diligence_requested",
            "submit-due-diligence": "due_diligence_submitted",
            "issue-indicative-terms": "indicative_terms_issued",
            close: "closed"
          })[funderEngagementTransition[2]];
          const data = await postgresStore.transitionFunderEngagement(principal.subject, organizationId,
            funderEngagementTransition[1], action, body, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
        if (url.pathname === "/api/funding-commitments" && req.method === "GET") {
          const engagementId = url.searchParams.get("engagementId") || null;
          const data = await postgresStore.listFundingCommitments(principal.subject, organizationId, engagementId);
          return respond(res, 200, { ...data, requestId });
        }
        if (url.pathname === "/api/funding-commitments" && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 24_000);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || typeof body.engagementId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{12}$/i.test(body.engagementId)
            || typeof body.amount !== "number" || !Number.isFinite(body.amount) || body.amount <= 0
            || typeof body.currency !== "string" || !/^[A-Z]{3}$/.test(body.currency)
            || !body.termsSnapshot || typeof body.termsSnapshot !== "object" || Array.isArray(body.termsSnapshot)) {
            return respond(res, 422, { error: "invalid_funding_commitment", requestId });
          }
          const data = await postgresStore.createFundingCommitment(principal.subject, organizationId, body, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingCommitmentTransition = url.pathname.match(/^\/api\/funding-commitments\/([0-9a-f-]{36})\/(accept|confirm-agreement|cancel)$/i);
        if (fundingCommitmentTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)) return respond(res, 422, { error: "invalid_funding_commitment_transition", requestId });
          const action = ({ accept: "accepted", "confirm-agreement": "agreement_confirmed", cancel: "cancelled" })[fundingCommitmentTransition[2]];
          const data = await postgresStore.transitionFundingCommitment(principal.subject, organizationId,
            fundingCommitmentTransition[1], action, body, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingDisbursementCollection = url.pathname.match(/^\/api\/funding-commitments\/([0-9a-f-]{36})\/disbursements$/i);
        if (fundingDisbursementCollection && req.method === "GET") {
          const data = await postgresStore.listFundingDisbursements(principal.subject, organizationId, fundingDisbursementCollection[1]);
          return respond(res, 200, { ...data, requestId });
        }
        if (fundingDisbursementCollection && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 4_096);
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !Number.isSafeInteger(body.installmentNumber) || typeof body.amount !== "number"
            || typeof body.currency !== "string" || typeof body.scheduledDate !== "string") {
            return respond(res, 422, { error: "invalid_funding_disbursement", requestId });
          }
          const data = await postgresStore.createFundingDisbursement(principal.subject, organizationId,
            { ...body, commitmentId: fundingDisbursementCollection[1] }, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
        const fundingDisbursementTransition = url.pathname.match(/^\/api\/funding-disbursements\/([0-9a-f-]{36})\/(paid|reverse|cancel)$/i);
        if (fundingDisbursementTransition && req.method === "POST") {
          if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
          const idempotencyKey = req.headers["idempotency-key"];
          if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
          const body = await readJson(req, 8_192);
          if (!body || typeof body !== "object" || Array.isArray(body)) return respond(res, 422, { error: "invalid_funding_disbursement_transition", requestId });
          const action = ({ paid: "paid", reverse: "reversed", cancel: "cancelled" })[fundingDisbursementTransition[2]];
          const data = await postgresStore.transitionFundingDisbursement(principal.subject, organizationId,
            fundingDisbursementTransition[1], action, body, idempotencyKey, requestId);
          return respond(res, data.replayed ? 200 : 201, { data, requestId });
        }
  return false;
}
