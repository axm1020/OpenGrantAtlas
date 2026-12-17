import { createRemoteJWKSet, jwtVerify } from "jose";

export function createOidcVerifier({
  issuer = process.env.OIDC_ISSUER,
  audience = process.env.OIDC_AUDIENCE,
  jwksUrl = process.env.OIDC_JWKS_URL,
  keySet = null
} = {}) {
  let issuerUrl;
  try {
    issuerUrl = new URL(issuer);
    if (issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password) throw new Error();
  } catch {
    throw new Error("OIDC_ISSUER must be a valid HTTPS issuer URL");
  }
  if (typeof audience !== "string" || !audience.trim()) {
    throw new Error("OIDC_AUDIENCE is required");
  }

  let jwks = keySet;
  if (jwks !== null && typeof jwks !== "function") {
    throw new Error("OIDC keySet must be a JOSE key resolver");
  }
  if (!jwks) {
    let keyUrl;
    try {
      keyUrl = new URL(jwksUrl);
      if (keyUrl.protocol !== "https:" || keyUrl.username || keyUrl.password) throw new Error();
    } catch {
      throw new Error("OIDC_JWKS_URL must be a valid HTTPS URL");
    }
    jwks = createRemoteJWKSet(keyUrl, {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000
    });
  }

  return async function verifyAccessToken(token) {
    if (typeof token !== "string" || token.length > 16_384) {
      throw new Error("invalid_access_token");
    }
    const { payload } = await jwtVerify(token, jwks, {
      issuer: issuerUrl.href.replace(/\/$/, "") === "https://" + issuerUrl.host ? issuerUrl.href : issuerUrl.href,
      audience,
      algorithms: ["RS256"]
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim() || payload.sub.length > 255) {
      throw new Error("invalid_token_subject");
    }
    return Object.freeze({
      subject: payload.sub,
      issuer: payload.iss,
      audience: payload.aud,
      expiresAt: payload.exp
    });
  };
}

export async function authenticateBearer(header, verifyAccessToken) {
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(header);
  if (!match) return null;
  try {
    return await verifyAccessToken(match[1]);
  } catch {
    return null;
  }
}
