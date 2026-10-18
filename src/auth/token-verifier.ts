import { Inject, Injectable } from "@nestjs/common";
import type { AuthInfo } from "@modelcontextprotocol/server";
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";

/** The realm's signing keys (a remote JWKS, cached and refreshed by jose). Tests provide a local key set. */
export const SIGNING_KEYS = Symbol("SIGNING_KEYS");

export function remoteSigningKeys(
  config: Pick<McpConfig, "jwksUrl">,
): JWTVerifyGetKey {
  return createRemoteJWKSet(config.jwksUrl);
}

/** Why a bearer token was refused. The message ends up in the 401 `error_description`, so it never contains the token. */
export class InvalidTokenError extends Error {}

/** The identity nexus-mcp acts for, taken from a verified access token. */
export interface NexusIdentity {
  /** Keycloak sub: the canonical user ID everywhere on the platform. */
  userId: string;
  username: string | undefined;
}

/** `AuthInfo.extra` as filled by {@link TokenVerifier}. */
export function identityOf(authInfo: AuthInfo | undefined): NexusIdentity {
  const identity = authInfo?.extra?.["identity"] as NexusIdentity | undefined;
  if (!identity)
    throw new Error("request reached a tool without a verified identity");
  return identity;
}

/**
 * Validates Keycloak access tokens for this resource server on every request
 * (no sessions): signature via the realm JWKS, `iss`, `exp`/`nbf`, `aud` must
 * contain the canonical MCP URI, `typ` must be an access token, and tokens of
 * the platform's own clients are refused even if their audience matches.
 */
@Injectable()
export class TokenVerifier {
  constructor(
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
    @Inject(SIGNING_KEYS) private readonly keys: JWTVerifyGetKey,
  ) {}

  async verify(token: string): Promise<AuthInfo> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer,
        audience: this.config.canonicalUri.href,
        requiredClaims: ["sub", "exp"],
        clockTolerance: 30,
      }));
    } catch (err) {
      throw new InvalidTokenError(describe(err));
    }

    // Keycloak marks access tokens with typ "Bearer"; ID and refresh tokens differ.
    if (payload["typ"] !== undefined && payload["typ"] !== "Bearer") {
      throw new InvalidTokenError("not an access token");
    }
    const clientId = typeof payload["azp"] === "string" ? payload["azp"] : "";
    if (!clientId) throw new InvalidTokenError("token has no authorized party");
    if (this.config.rejectedClientIds.has(clientId)) {
      throw new InvalidTokenError(
        "token was issued to a client that may not use this server",
      );
    }

    const scope = typeof payload["scope"] === "string" ? payload["scope"] : "";
    const identity: NexusIdentity = {
      userId: payload.sub as string,
      username:
        typeof payload["preferred_username"] === "string"
          ? payload["preferred_username"]
          : undefined,
    };
    return {
      token,
      clientId,
      scopes: scope.split(" ").filter(Boolean),
      expiresAt: payload.exp,
      resource: this.config.canonicalUri,
      resourceMetadataUrl: this.config.resourceMetadataUrl,
      extra: { identity },
    };
  }
}

function describe(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired) return "token expired";
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    return `token ${err.claim} claim is not valid for this server`;
  }
  if (err instanceof joseErrors.JWSSignatureVerificationFailed)
    return "token signature is invalid";
  if (err instanceof joseErrors.JWKSNoMatchingKey)
    return "token was not signed by the realm";
  if (err instanceof joseErrors.JOSEError) return "token is malformed";
  return "token could not be verified";
}
