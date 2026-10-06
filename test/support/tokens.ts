import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
} from "jose";

export const ISSUER = "https://auth.nexus.test/realms/nexus";
export const RESOURCE = "https://mcp.nexus.test/mcp";
export const CLAUDE_CLIENT =
  "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** A realm signing key and a key set that trusts it, like Keycloak's JWKS. */
export async function realmKeys(): Promise<{
  keys: JWTVerifyGetKey;
  sign: (
    claims?: Record<string, unknown>,
    options?: { expiresIn?: string | number; key?: CryptoKey },
  ) => Promise<string>;
  otherKey: CryptoKey;
}> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", {
    extractable: true,
  });
  const other = await generateKeyPair("RS256", { extractable: true });
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "realm-key",
    alg: "RS256",
    use: "sig",
  };
  return {
    keys: createLocalJWKSet({ keys: [jwk] }),
    otherKey: other.privateKey as CryptoKey,
    sign: (claims = {}, options = {}) =>
      new SignJWT({
        typ: "Bearer",
        azp: CLAUDE_CLIENT,
        scope: "openid nexus:read",
        preferred_username: "alice",
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: "realm-key" })
        .setSubject((claims["sub"] as string | undefined) ?? "sub-alice")
        .setIssuer((claims["iss"] as string | undefined) ?? ISSUER)
        .setAudience(
          (claims["aud"] as string | string[] | undefined) ?? RESOURCE,
        )
        .setIssuedAt()
        .setExpirationTime(options.expiresIn ?? "5m")
        .sign(options.key ?? (privateKey as CryptoKey)),
  };
}
