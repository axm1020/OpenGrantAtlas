import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from "jose";
import { createOidcVerifier, authenticateBearer } from "../src/oidc.js";

test("requires explicit HTTPS issuer, audience, and JWKS URL", () => {
  assert.throws(() => createOidcVerifier({}), /OIDC_ISSUER/);
  assert.throws(() => createOidcVerifier({
    issuer: "http://issuer.example",
    audience: "opengrant",
    jwksUrl: "https://issuer.example/jwks"
  }), /HTTPS issuer/);
  assert.throws(() => createOidcVerifier({
    issuer: "https://issuer.example",
    audience: "opengrant",
    jwksUrl: "http://issuer.example/jwks"
  }), /HTTPS URL/);
});

test("accepts only correctly signed tokens for the configured issuer and audience", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const verifier = createOidcVerifier({
    issuer: "https://issuer.example",
    audience: "opengrant",
    jwksUrl: "https://issuer.example/.well-known/jwks.json",
    keySet: createLocalJWKSet({ keys: [jwk] })
  });
  const token = await new SignJWT({ scope: "projects:read" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer("https://issuer.example")
    .setAudience("opengrant")
    .setSubject("user-123")
    .setExpirationTime("5m")
    .sign(privateKey);
  const claims = await verifier(token);
  assert.equal(claims.subject, "user-123");
  assert.equal(await authenticateBearer(`Bearer ${token}`, verifier).then(x => x.subject), "user-123");
  assert.equal(await authenticateBearer("Basic abc", verifier), null);
  assert.equal(await authenticateBearer("Bearer invalid", verifier), null);
  assert.equal(await verifier("x".repeat(16_385)).catch(() => null), null);
});

test("rejects expired and wrong-audience tokens", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "key";
  const { jwtVerify, createLocalJWKSet } = await import("jose");
  const keys = createLocalJWKSet({ keys: [jwk] });
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "key" })
    .setIssuer("https://issuer.example")
    .setAudience("wrong-client")
    .setSubject("user-123")
    .setExpirationTime("5m")
    .sign(privateKey);
  const expiredToken = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "key" })
    .setIssuer("https://issuer.example")
    .setAudience("opengrant")
    .setSubject("user-123")
    .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
    .sign(privateKey);
  await assert.rejects(() => jwtVerify(token, keys, {
    issuer: "https://issuer.example",
    audience: "opengrant",
    algorithms: ["RS256"]
  }));
  await assert.rejects(() => jwtVerify(expiredToken, keys, {
    issuer: "https://issuer.example",
    audience: "opengrant",
    algorithms: ["RS256"]
  }));
});
