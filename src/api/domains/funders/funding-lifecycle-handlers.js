import { send } from "../../http.js";

const respond = (...args) => { send(...args); return true; };

export async function handleFundingLifecycle({
  req, res, url, requestId, postgresStore, principal, organizationId, readJson
}) {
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
              || typeof body.engagementId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.engagementId)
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
