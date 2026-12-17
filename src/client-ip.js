import { isIP } from "node:net";

export function parseTrustedProxyIps(value = "") {
  if (typeof value !== "string" || value.length > 4_096) {
    throw new TypeError("TRUSTED_PROXY_IPS must be a comma-separated list of IP addresses");
  }
  const entries = value.split(",").map(item => item.trim()).filter(Boolean);
  if (entries.length > 100 || entries.some(address => isIP(address) === 0)) {
    throw new TypeError("TRUSTED_PROXY_IPS contains an invalid IP address");
  }
  return new Set(entries);
}

export function resolveClientIp(remoteAddress, forwardedFor, trustedProxyIps) {
  const peer = typeof remoteAddress === "string" ? remoteAddress : "";
  if (isIP(peer) === 0 || !(trustedProxyIps instanceof Set) || !trustedProxyIps.has(peer)) {
    return peer || "unknown";
  }
  if (typeof forwardedFor !== "string" || forwardedFor.length === 0 || forwardedFor.length > 2_048) {
    return peer;
  }

  const chain = forwardedFor.split(",").map(value => value.trim());
  if (chain.length === 0 || chain.length > 20 || chain.some(address => isIP(address) === 0)) {
    return peer;
  }

  // Walk from the trusted socket peer toward the client. Never trust values
  // to the left of the first untrusted hop; they may be attacker-supplied.
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const address = chain[index];
    if (!trustedProxyIps.has(address)) return address;
  }
  // A forwarding chain containing only trusted proxies has no attributable
  // client hop. Keep the socket peer as the conservative rate-limit identity.
  return peer;
}
