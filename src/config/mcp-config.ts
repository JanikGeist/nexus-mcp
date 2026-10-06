/**
 * Everything nexus-mcp reads from the environment, validated once at boot so a
 * misconfigured deployment fails on start instead of on the first AI request.
 */
export interface McpConfig {
  /** The MCP endpoint and RFC 8707 resource: what users paste into Claude, the PRM `resource` and the required token `aud`. */
  canonicalUri: URL;
  /** Keycloak realm issuer (public URL), e.g. `https://auth.<domain>/realms/nexus`. Must equal the tokens' `iss`. */
  issuer: string;
  /** Where the signing keys are fetched. Defaults to the issuer's certs endpoint. */
  jwksUrl: URL;
  /** URL of this server's Protected Resource Metadata (path-inserted form, RFC 9728 §3.1). */
  resourceMetadataUrl: string;
  /** Origins (scheme://host[:port]) allowed to call /mcp from a browser. A request without Origin is always allowed. */
  allowedOrigins: Set<string>;
  /** First-party clients whose tokens must never be accepted here, even with the right audience. */
  rejectedClientIds: Set<string>;
  /** Authenticated MCP requests per (user, client) and minute. */
  rateLimitPerMinute: number;
}

/** The only scope nexus-mcp asks for in TKT-70 (consent text "Read your Nexus data"). */
export const READ_SCOPE = "nexus:read";

/** Keycloak clients of the platform itself (web login, Home Assistant, nexus-user's admin client). */
const DEFAULT_REJECTED_CLIENT_IDS = [
  "oauth2-proxy",
  "home-assistant",
  "nexus-user-admin",
];

export class McpConfigError extends Error {
  constructor(problems: string[]) {
    super(`Invalid nexus-mcp configuration: ${problems.join("; ")}`);
  }
}

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const problems: string[] = [];

  const canonicalUri = parseUrl(
    env["MCP_CANONICAL_URI"],
    "MCP_CANONICAL_URI",
    problems,
  );
  if (canonicalUri && (canonicalUri.hash || canonicalUri.search)) {
    problems.push("MCP_CANONICAL_URI must not have a query or fragment");
  }

  const issuer = (env["KEYCLOAK_ISSUER"] ?? "").replace(/\/+$/, "");
  parseUrl(issuer, "KEYCLOAK_ISSUER", problems);

  const jwksUrl = parseUrl(
    env["KEYCLOAK_JWKS_URL"] || `${issuer}/protocol/openid-connect/certs`,
    "KEYCLOAK_JWKS_URL",
    problems,
  );

  const rateLimitPerMinute = Number(env["MCP_RATE_LIMIT_PER_MINUTE"] ?? "60");
  if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 1) {
    problems.push("MCP_RATE_LIMIT_PER_MINUTE must be a positive integer");
  }

  const allowedOrigins = new Set<string>();
  for (const origin of list(env["MCP_ALLOWED_ORIGINS"])) {
    const url = parseUrl(origin, "MCP_ALLOWED_ORIGINS", problems);
    if (url) allowedOrigins.add(url.origin);
  }

  if (problems.length > 0 || !canonicalUri || !jwksUrl) {
    throw new McpConfigError(problems);
  }

  return {
    canonicalUri,
    issuer,
    jwksUrl,
    resourceMetadataUrl: protectedResourceMetadataUrl(canonicalUri),
    allowedOrigins,
    rejectedClientIds: new Set([
      ...DEFAULT_REJECTED_CLIENT_IDS,
      ...list(env["MCP_REJECTED_CLIENT_IDS"]),
    ]),
    rateLimitPerMinute,
  };
}

/** `https://mcp.example/mcp` → `https://mcp.example/.well-known/oauth-protected-resource/mcp` (RFC 9728 §3.1). */
export function protectedResourceMetadataUrl(resource: URL): string {
  const path = resource.pathname === "/" ? "" : resource.pathname;
  return `${resource.origin}/.well-known/oauth-protected-resource${path}`;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseUrl(
  value: string | undefined,
  name: string,
  problems: string[],
): URL | undefined {
  if (!value) {
    problems.push(`${name} is required`);
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      problems.push(`${name} must be an http(s) URL`);
      return undefined;
    }
    return url;
  } catch {
    problems.push(`${name} is not a valid URL: ${value}`);
    return undefined;
  }
}
