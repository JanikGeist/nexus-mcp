import { createHash } from "node:crypto";

/**
 * sha256 of an HTTP request as it travels: method, request target (path and
 * query exactly as sent, still percent-encoded) and body bytes. nexus-mcp
 * stores it when it claims an approval; mcp-gate computes it from what Traefik
 * forwards (X-Forwarded-Method, X-Forwarded-Uri, the forwarded body), so an
 * approval opens exactly one request and nothing else (TKT-130).
 */
export function requestFingerprint(
  method: string,
  uri: string,
  body: string | Uint8Array | undefined,
): string {
  const hash = createHash("sha256");
  hash.update(`${method.toUpperCase()}\n${uri}\n`);
  if (body !== undefined && body.length > 0) hash.update(body);
  return hash.digest("hex");
}
