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
  /** Services whose `@McpTool` operations become tools (empty = only nexus.whoami). */
  specSources: SpecSource[];
  /** Public base URL of the platform: tool calls go through Traefik like any client's. */
  apiBaseUrl: URL;
  /** Keycloak token endpoint for the token exchange (public issuer host, so `iss` matches). */
  tokenEndpoint: URL;
  /** nexus-mcp's own Keycloak client (client_id = the MCP URI), the requester in the exchange. */
  clientId: string;
  clientSecret: string;
  /** Audience of exchanged tokens; only oauth2-proxy-bearer accepts it. */
  apiAudience: string;
  /**
   * Services that act as the user in turn (they exchange the token again for a
   * call to another service, e.g. nexus-vacations → nexus-sharing). Keycloak only
   * lets a service exchange a token addressed to it, so these are audiences too.
   */
  delegatingServices: string[];
  /** How often the services' OpenAPI documents are reloaded. */
  specRefreshMs: number;
  /** Token exchanges per user and minute (cache misses only). */
  exchangesPerMinute: number;
  /** nexus-realtime on the Docker network, for the approvals banner. */
  realtimeUrl: URL;
}

/** A service that contributes tools: `name` is the tool-name and scope prefix. */
export interface SpecSource {
  name: string;
  /** Where nexus-mcp fetches `/openapi.json` (Docker network). */
  specUrl: URL;
  /** Public path prefix Traefik routes to the service, e.g. `/api/todos`. */
  basePath: string;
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

  const specSources = parseSpecSources(env["MCP_SPEC_SOURCES"], problems);
  const apiBaseUrl = parseUrl(
    env["MCP_API_BASE_URL"],
    "MCP_API_BASE_URL",
    problems,
  );
  if (apiBaseUrl && apiBaseUrl.pathname !== "/") {
    problems.push("MCP_API_BASE_URL must be an origin without a path");
  }
  const tokenEndpoint = parseUrl(
    env["KEYCLOAK_TOKEN_URL"] || `${issuer}/protocol/openid-connect/token`,
    "KEYCLOAK_TOKEN_URL",
    problems,
  );
  const clientSecret = env["MCP_CLIENT_SECRET"] ?? "";
  if (specSources.length > 0 && !clientSecret) {
    problems.push("MCP_CLIENT_SECRET is required when MCP_SPEC_SOURCES is set");
  }
  const specRefreshSeconds = Number(env["MCP_SPEC_REFRESH_SECONDS"] ?? "300");
  const exchangesPerMinute = Number(env["MCP_EXCHANGES_PER_MINUTE"] ?? "60");
  for (const [name, value] of [
    ["MCP_SPEC_REFRESH_SECONDS", specRefreshSeconds],
    ["MCP_EXCHANGES_PER_MINUTE", exchangesPerMinute],
  ] as const) {
    if (!Number.isInteger(value) || value < 1)
      problems.push(`${name} must be a positive integer`);
  }

  const realtimeUrl = parseUrl(
    env["REALTIME_URL"] || "http://nexus-realtime:3000",
    "REALTIME_URL",
    problems,
  );

  if (
    problems.length > 0 ||
    !realtimeUrl ||
    !canonicalUri ||
    !jwksUrl ||
    !apiBaseUrl ||
    !tokenEndpoint
  ) {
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
    specSources,
    apiBaseUrl,
    tokenEndpoint,
    clientId: env["MCP_CLIENT_ID"] || canonicalUri.href,
    clientSecret,
    apiAudience: env["MCP_API_AUDIENCE"] || "nexus-api",
    delegatingServices:
      env["MCP_DELEGATING_SERVICES"] === undefined
        ? ["nexus-vacations"]
        : list(env["MCP_DELEGATING_SERVICES"]),
    specRefreshMs: specRefreshSeconds * 1000,
    exchangesPerMinute,
    realtimeUrl,
  };
}

/**
 * `todos=http://nexus-todos:3000/openapi.json,meals=…` → sources. The public
 * base path is `/api/<name>`, or `name=url@/api/path` to override it.
 */
export function parseSpecSources(
  value: string | undefined,
  problems: string[],
): SpecSource[] {
  const sources: SpecSource[] = [];
  for (const entry of list(value)) {
    const match =
      /^([a-z][a-z0-9_]{0,31})=([^@\s]+)(?:@(\/[a-z0-9/_-]*[a-z0-9_-]))?$/.exec(
        entry,
      );
    const specUrl = match
      ? parseUrl(match[2], "MCP_SPEC_SOURCES", problems)
      : undefined;
    if (!match || !specUrl) {
      problems.push(
        `MCP_SPEC_SOURCES entry "${entry}" must look like name=http://service/openapi.json[@/api/path]`,
      );
      continue;
    }
    const name = match[1] as string;
    if (sources.some((s) => s.name === name))
      problems.push(`MCP_SPEC_SOURCES names "${name}" twice`);
    sources.push({ name, specUrl, basePath: match[3] ?? `/api/${name}` });
  }
  return sources;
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

export function parseUrl(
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
