import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Request, RequestHandler, Response } from "express";
import { READ_SCOPE, type McpConfig } from "../config/mcp-config";
import { InvalidTokenError, type TokenVerifier } from "../auth/token-verifier";

/** Express request after {@link bearerAuth}: `auth` is what the MCP node adapter forwards as `authInfo`. */
export type AuthenticatedRequest = Request & { auth: AuthInfo };

/**
 * OAuth 2.1 resource-server gate for /mcp (MCP authorization spec, RFC 6750,
 * RFC 9728). Every request needs a bearer token; there are no sessions, and
 * `X-Auth-Request-*` headers are never read on this host.
 *
 * - no token → 401 with `resource_metadata` and `scope`, so the client can discover Keycloak and ask for `nexus:read`
 * - invalid, expired, wrong `aud`/`iss`, first-party client → 401 `invalid_token`
 * - valid but without `nexus:read` → 403 `insufficient_scope`
 */
export function bearerAuth(
  verifier: TokenVerifier,
  config: McpConfig,
): RequestHandler {
  return (req, res, next) => {
    const token = bearerToken(req);
    if (token === undefined) {
      challenge(res, 401, config, {});
      return;
    }
    verifier.verify(token).then(
      (auth) => {
        if (!auth.scopes.includes(READ_SCOPE)) {
          challenge(res, 403, config, {
            error: "insufficient_scope",
            error_description: `the token lacks the ${READ_SCOPE} scope`,
          });
          return;
        }
        (req as AuthenticatedRequest).auth = auth;
        next();
      },
      (err: unknown) => {
        if (!(err instanceof InvalidTokenError)) {
          next(err);
          return;
        }
        challenge(res, 401, config, {
          error: "invalid_token",
          error_description: err.message,
        });
      },
    );
  };
}

/** The token from `Authorization: Bearer <token>`; query-string tokens are not accepted (bearer_methods_supported: header). */
function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)\s*$/i.exec(header);
  return match?.[1] ?? "";
}

function challenge(
  res: Response,
  status: 401 | 403,
  config: McpConfig,
  error: { error?: string; error_description?: string },
): void {
  const params: [string, string][] = [];
  if (error.error) params.push(["error", error.error]);
  if (error.error_description)
    params.push(["error_description", error.error_description]);
  params.push(["resource_metadata", config.resourceMetadataUrl]);
  if (status === 403 || !error.error) params.push(["scope", READ_SCOPE]);

  res.setHeader(
    "WWW-Authenticate",
    `Bearer ${params.map(([k, v]) => `${k}="${v.replace(/["\\]/g, "")}"`).join(", ")}`,
  );
  res.status(status).json({
    error: error.error ?? "unauthorized",
    ...(error.error_description
      ? { error_description: error.error_description }
      : {}),
  });
}
