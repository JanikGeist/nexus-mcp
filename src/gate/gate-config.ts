import {
  McpConfigError,
  parseSpecSources,
  parseUrl,
  type McpConfig,
} from "../config/mcp-config";

/**
 * Everything the mcp-gate needs, and nothing more (TKT-130): it verifies the
 * exchanged token, maps the request onto the offered tools and checks a
 * sensitive call's approval. No client secret, broker or server database user.
 */
export type GateConfig = Pick<
  McpConfig,
  | "issuer"
  | "jwksUrl"
  | "apiAudience"
  | "clientId"
  | "apiBaseUrl"
  | "specSources"
  | "specRefreshMs"
> & {
  /** Its own MySQL user: reads approvals, may only mark one as consumed. */
  databaseUrl: string;
};

export function loadGateConfig(
  env: NodeJS.ProcessEnv = process.env,
): GateConfig {
  const problems: string[] = [];

  const issuer = (env["KEYCLOAK_ISSUER"] ?? "").replace(/\/+$/, "");
  parseUrl(issuer, "KEYCLOAK_ISSUER", problems);
  const jwksUrl = parseUrl(
    env["KEYCLOAK_JWKS_URL"] || `${issuer}/protocol/openid-connect/certs`,
    "KEYCLOAK_JWKS_URL",
    problems,
  );
  const canonicalUri = env["MCP_CANONICAL_URI"] ?? "";
  const clientId = env["MCP_CLIENT_ID"] || canonicalUri;
  if (!clientId) problems.push("MCP_CLIENT_ID or MCP_CANONICAL_URI is not set");
  const apiBaseUrl = parseUrl(
    env["MCP_API_BASE_URL"],
    "MCP_API_BASE_URL",
    problems,
  );
  if (apiBaseUrl && apiBaseUrl.pathname !== "/") {
    problems.push("MCP_API_BASE_URL must be an origin without a path");
  }
  const specSources = parseSpecSources(env["MCP_SPEC_SOURCES"], problems);
  const specRefreshSeconds = Number(env["MCP_SPEC_REFRESH_SECONDS"] ?? "300");
  if (!Number.isInteger(specRefreshSeconds) || specRefreshSeconds < 1) {
    problems.push("MCP_SPEC_REFRESH_SECONDS must be a positive integer");
  }
  const databaseUrl = env["MCP_GATE_DATABASE_URL"] ?? "";
  if (!databaseUrl.startsWith("mysql://")) {
    problems.push("MCP_GATE_DATABASE_URL is not a mysql:// URL");
  }

  if (problems.length > 0 || !jwksUrl || !apiBaseUrl) {
    throw new McpConfigError(problems);
  }
  return {
    issuer,
    jwksUrl,
    apiAudience: env["MCP_API_AUDIENCE"] || "nexus-api",
    clientId,
    apiBaseUrl,
    specSources,
    specRefreshMs: specRefreshSeconds * 1000,
    databaseUrl,
  };
}
