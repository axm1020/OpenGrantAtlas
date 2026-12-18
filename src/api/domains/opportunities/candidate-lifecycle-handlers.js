import { queryInteger, send } from "../../http.js";

const respond = (...args) => { send(...args); return true; };

export async function handleOpportunityCandidateLifecycle({
  req, res, url, requestId, postgresStore, principal, organizationId,
  queryInteger: parseInteger = queryInteger, readJson
}) {
          if (url.pathname === "/api/opportunity-candidates" && req.method === "GET") {
            const page = await postgresStore.listFundingProgramConcepts(principal.subject, organizationId, {
              limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100),
              offset: parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000)
            });
            return respond(res, 200, { ...page, requestId });
          }
          if (url.pathname === "/api/opportunity-candidates" && req.method === "POST") {
            if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
            const idempotencyKey = req.headers["idempotency-key"];
            if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
              return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
            }
            const body = await readJson(req, 64_000);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || typeof body.title !== "string" || body.title.trim().length < 8 || body.title.length > 240
              || !body.concept || typeof body.concept !== "object" || Array.isArray(body.concept)
              || !Array.isArray(body.sourceNeedIds) || body.sourceNeedIds.length < 2 || body.sourceNeedIds.length > 30
              || body.sourceNeedIds.some(id => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
              return respond(res, 422, { error: "invalid_opportunity_candidate", requestId });
            }
            const data = await postgresStore.createFundingProgramConcept(principal.subject, organizationId, {
              title: body.title.trim(), concept: body.concept, sourceNeedIds: body.sourceNeedIds
            }, idempotencyKey, requestId);
            return respond(res, data.replayed ? 200 : 201, { data, requestId });
          }
          const candidateSourceAmendment = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/source-amendments$/i);
          if (candidateSourceAmendment && req.method === "GET") {
            const page = await postgresStore.listFundingProgramConceptSourceAmendments(
              principal.subject, organizationId, candidateSourceAmendment[1], {
                limit: parseInteger(url.searchParams.get("limit"), 50, 1, 100)
              }
            );
            return respond(res, 200, { ...page, requestId });
          }
          if (candidateSourceAmendment && req.method === "POST") {
            if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
            const idempotencyKey = req.headers["idempotency-key"];
            if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
              return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
            }
            const body = await readJson(req, 16_000);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
              || typeof body.baseSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.baseSnapshotSha256)
              || !Array.isArray(body.sourceNeedIds) || body.sourceNeedIds.length < 2 || body.sourceNeedIds.length > 30
              || body.sourceNeedIds.some(id => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
              || new Set(body.sourceNeedIds.map(id => id.toLowerCase())).size !== body.sourceNeedIds.length
              || typeof body.reason !== "string" || body.reason.trim().length < 20 || body.reason.length > 2000) {
              return respond(res, 422, { error: "invalid_opportunity_candidate_source_amendment", requestId });
            }
            const data = await postgresStore.createFundingProgramConceptSourceAmendment(
              principal.subject, organizationId, candidateSourceAmendment[1], {
                expectedVersion: body.expectedVersion,
                baseSnapshotSha256: body.baseSnapshotSha256,
                sourceNeedIds: body.sourceNeedIds,
                reason: body.reason
              }, idempotencyKey, requestId
            );
            return respond(res, data.replayed ? 200 : 201, { data, requestId });
          }
          const candidateSourceAmendmentApproval = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/source-amendments\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/approvals$/i);
          if (candidateSourceAmendmentApproval && req.method === "POST") {
            if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
            const idempotencyKey = req.headers["idempotency-key"];
            if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
              return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
            }
            const body = await readJson(req, 4_096);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || typeof body.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotSha256)
              || !["approved", "rejected", "revoked"].includes(body.action)) {
              return respond(res, 422, { error: "invalid_opportunity_candidate_source_amendment_decision", requestId });
            }
            const data = await postgresStore.recordFundingProgramConceptSourceAmendmentDecision(
              principal.subject, organizationId, candidateSourceAmendmentApproval[1],
              candidateSourceAmendmentApproval[2], {
                snapshotSha256: body.snapshotSha256, action: body.action
              }, idempotencyKey, requestId
            );
            if (data.amendment_status === "superseded") return respond(res, 409, { data, error: "candidate_source_amendment_superseded", requestId });
            return respond(res, data.replayed ? 200 : 201, { data, requestId });
          }
          const candidateRevision = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/revisions$/i);
          if (candidateRevision && req.method === "POST") {
            if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
            const idempotencyKey = req.headers["idempotency-key"];
            if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
              return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
            }
            const body = await readJson(req, 64_000);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1
              || typeof body.title !== "string" || body.title.trim().length < 8 || body.title.length > 240
              || !body.concept || typeof body.concept !== "object" || Array.isArray(body.concept)
              || Buffer.byteLength(JSON.stringify(body.concept), "utf8") > 50_000) {
              return respond(res, 422, { error: "invalid_opportunity_candidate_revision", requestId });
            }
            const data = await postgresStore.reviseFundingProgramConcept(
              principal.subject, organizationId, candidateRevision[1], {
                expectedVersion: body.expectedVersion, title: body.title.trim(), concept: body.concept
              }, idempotencyKey, requestId
            );
            return respond(res, data.replayed ? 200 : 201, { data, requestId });
          }
          const candidateApproval = url.pathname.match(/^\/api\/opportunity-candidates\/([0-9a-f-]{36})\/approvals$/i);
          if (candidateApproval && req.method === "POST") {
            if (!req.headers["content-type"]?.toLowerCase().includes("application/json")) return respond(res, 415, { error: "application_json_required", requestId });
            const idempotencyKey = req.headers["idempotency-key"];
            if (typeof idempotencyKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
              return respond(res, 400, { error: "valid_idempotency_key_required", requestId });
            }
            const body = await readJson(req, 4_096);
            if (!body || typeof body !== "object" || Array.isArray(body)
              || typeof body.candidateOwnerOrganizationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.candidateOwnerOrganizationId)
              || typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1
              || typeof body.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotSha256)
              || !["approved", "revoked"].includes(body.action)) {
              return respond(res, 422, { error: "invalid_opportunity_candidate_approval", requestId });
            }
            const data = await postgresStore.recordFundingProgramConceptApproval(principal.subject, organizationId, {
              candidateOwnerOrganizationId: body.candidateOwnerOrganizationId,
              conceptId: candidateApproval[1], version: body.version,
              snapshotSha256: body.snapshotSha256, action: body.action
            }, idempotencyKey, requestId);
            return respond(res, data.replayed ? 200 : 201, { data, requestId });
          }
  
  return false;
}
