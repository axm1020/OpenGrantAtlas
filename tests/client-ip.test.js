import test from "node:test";
import assert from "node:assert/strict";
import { parseTrustedProxyIps, resolveClientIp } from "../src/client-ip.js";

test("proxy forwarding is ignored by default", () => {
  const trusted = parseTrustedProxyIps("");
  assert.equal(resolveClientIp("203.0.113.8", "198.51.100.10", trusted), "203.0.113.8");
});

test("uses the nearest untrusted hop behind an explicitly trusted proxy", () => {
  const trusted = parseTrustedProxyIps("10.0.0.10, 10.0.0.11");
  assert.equal(
    resolveClientIp("10.0.0.11", "198.51.100.24, 10.0.0.10", trusted),
    "198.51.100.24"
  );
});

test("does not allow a client to spoof the left side of a proxy chain", () => {
  const trusted = parseTrustedProxyIps("10.0.0.10");
  assert.equal(
    resolveClientIp("10.0.0.10", "192.0.2.123, 198.51.100.77", trusted),
    "198.51.100.77"
  );
});

test("ignores forwarding headers from an untrusted direct peer", () => {
  const trusted = parseTrustedProxyIps("10.0.0.10");
  assert.equal(resolveClientIp("203.0.113.8", "192.0.2.123", trusted), "203.0.113.8");
});

test("fails closed to the socket peer for malformed, oversized, or excessive proxy chains", () => {
  const trusted = parseTrustedProxyIps("10.0.0.10");
  assert.equal(resolveClientIp("10.0.0.10", "spoofed, 192.0.2.1", trusted), "10.0.0.10");
  assert.equal(resolveClientIp("10.0.0.10", "192.0.2.1,".repeat(30), trusted), "10.0.0.10");
  assert.equal(resolveClientIp("10.0.0.10", "x".repeat(2049), trusted), "10.0.0.10");
});

test("validates the trusted proxy allowlist strictly", () => {
  assert.deepEqual([...parseTrustedProxyIps("10.0.0.1, 2001:db8::1")], ["10.0.0.1", "2001:db8::1"]);
  assert.throws(() => parseTrustedProxyIps("10.0.0.1,not-an-ip"), /invalid IP address/);
  assert.throws(() => parseTrustedProxyIps("10.0.0.1,".repeat(110)), /invalid IP address/);
});

test("falls back to the socket peer when every forwarded hop is trusted", () => {
  const trusted = parseTrustedProxyIps("10.0.0.10, 10.0.0.11");
  assert.equal(resolveClientIp("10.0.0.11", "10.0.0.10", trusted), "10.0.0.11");
});
