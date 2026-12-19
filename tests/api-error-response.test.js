import test from "node:test";
import assert from "node:assert/strict";
import { sendApiError } from "../src/api/error-response.js";

function capture(error) {
  let response;
  const send = (_res, status, payload, headers) => { response = { status, payload, headers }; return response; };
  const result = sendApiError({}, error, "request-test", send);
  return response || result;
}

test("API error mapper preserves authorization and conflict semantics", () => {
  assert.equal(capture({ code: "ORGANIZATION_ACCESS_DENIED" }).status, 403);
  assert.equal(capture({ code: "PARTNER_CAPACITY_RESERVATION_NOT_FOUND" }).status, 404);
  assert.equal(capture({ code: "PARTNER_CAPACITY_RESERVATION_IDEMPOTENCY_KEY_REUSED" }).status, 409);
  assert.equal(capture({ code: "42501" }).status, 403);
});

test("API error mapper returns stable client errors for malformed requests", () => {
  assert.equal(capture(new TypeError("bad input")).status, 400);
  assert.equal(capture({ code: "OPPORTUNITY_NOT_FOUND" }).status, 404);
});
