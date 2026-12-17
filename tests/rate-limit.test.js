import test from "node:test";
import assert from "node:assert/strict";
import { createFixedWindowRateLimiter } from "../src/rate-limit.js";

test("allows the configured number of requests and returns retry-after on overflow", () => {
  let now = 10_000;
  const limiter = createFixedWindowRateLimiter({ limit: 2, windowMs: 60_000, now: () => now });

  assert.equal(limiter.consume("client-a"), 0);
  assert.equal(limiter.consume("client-a"), 0);
  assert.equal(limiter.consume("client-a"), 60);
  now += 1_500;
  assert.equal(limiter.consume("client-a"), 59);
});

test("isolates clients and resets expired windows", () => {
  let now = 0;
  const limiter = createFixedWindowRateLimiter({ limit: 1, windowMs: 1_000, now: () => now });

  assert.equal(limiter.consume("client-a"), 0);
  assert.equal(limiter.consume("client-a"), 1);
  assert.equal(limiter.consume("client-b"), 0);
  now = 1_000;
  assert.equal(limiter.consume("client-a"), 0);
});

test("fails closed when the bucket capacity is exhausted by active clients", () => {
  const limiter = createFixedWindowRateLimiter({
    limit: 10,
    windowMs: 5_000,
    maxBuckets: 1,
    now: () => 0
  });

  assert.equal(limiter.consume("client-a"), 0);
  assert.equal(limiter.consume("client-b"), 5);
  assert.equal(limiter.consume("client-a"), 0);
});

test("reclaims expired buckets before rejecting a new client", () => {
  let now = 0;
  const limiter = createFixedWindowRateLimiter({
    limit: 1,
    windowMs: 1_000,
    maxBuckets: 1,
    now: () => now
  });

  assert.equal(limiter.consume("client-a"), 0);
  now = 1_000;
  assert.equal(limiter.consume("client-b"), 0);
});

test("rejects invalid configuration and keys", () => {
  assert.throws(() => createFixedWindowRateLimiter({ limit: 0 }), /positive safe integer/);
  const limiter = createFixedWindowRateLimiter();
  assert.throws(() => limiter.consume(""), /rate-limit key/);
});

test("independent limiter instances maintain separate traffic-class budgets", () => {
  const api = createFixedWindowRateLimiter({ limit: 1, now: () => 0 });
  const assets = createFixedWindowRateLimiter({ limit: 2, now: () => 0 });

  assert.equal(assets.consume("client-a"), 0);
  assert.equal(assets.consume("client-a"), 0);
  assert.equal(assets.consume("client-a"), 60);
  assert.equal(api.consume("client-a"), 0);
  assert.equal(api.consume("client-a"), 60);
});
