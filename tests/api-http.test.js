import test from "node:test";
import assert from "node:assert/strict";
import { queryInteger, send, readJson } from "../src/api/http.js";

test("queryInteger preserves fallback and clamps safe integer inputs", () => {
  assert.equal(queryInteger(null, 7, 1, 20), 7);
  assert.equal(queryInteger("not-a-number", 7, 1, 20), 7);
  assert.equal(queryInteger("0", 7, 1, 20), 1);
  assert.equal(queryInteger("25", 7, 1, 20), 20);
  assert.equal(queryInteger("12", 7, 1, 20), 12);
  assert.equal(queryInteger("9007199254740992", 7, 1, 20), 7);
});

test("send applies the security headers and serializes the response payload", () => {
  let status;
  let headers;
  let body;
  const response = {
    writeHead(code, value) { status = code; headers = value; },
    end(value) { body = value; }
  };
  send(response, 201, { ok: true }, { "x-test": "present" });
  assert.equal(status, 201);
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-frame-options"], "DENY");
  assert.equal(headers["x-test"], "present");
  assert.deepEqual(JSON.parse(body), { ok: true });
});

test("readJson parses bounded UTF-8 JSON request bodies", async () => {
  const request = (async function* () {
    yield Buffer.from('{"need":"water"}');
  })();
  assert.deepEqual(await readJson(request), { need: "water" });
});

test("readJson rejects oversized bodies with HTTP 413", async () => {
  const request = (async function* () {
    yield Buffer.from('{"payload":"too long"}');
  })();
  await assert.rejects(readJson(request, 5), error => error.status === 413 && error.message === "payload_too_large");
});

test("readJson rejects malformed JSON with HTTP 400", async () => {
  const request = (async function* () {
    yield Buffer.from("{invalid");
  })();
  await assert.rejects(readJson(request), error => error.status === 400 && error.message === "invalid_json");
});
