import {
  McpConfigError,
  loadMcpConfig,
  protectedResourceMetadataUrl,
} from "../../src/config/mcp-config";

const base = {
  MCP_CANONICAL_URI: "https://mcp.example.de/mcp",
  KEYCLOAK_ISSUER: "https://auth.example.de/realms/nexus/",
  MCP_API_BASE_URL: "https://example.de",
};

describe("loadMcpConfig", () => {
  it("derives the JWKS and PRM URLs and normalises the issuer", () => {
    const config = loadMcpConfig({
      ...base,
      MCP_ALLOWED_ORIGINS: "https://claude.ai, http://localhost:6274/",
    });
    expect(config.issuer).toBe("https://auth.example.de/realms/nexus");
    expect(config.jwksUrl.href).toBe(
      "https://auth.example.de/realms/nexus/protocol/openid-connect/certs",
    );
    expect(config.resourceMetadataUrl).toBe(
      "https://mcp.example.de/.well-known/oauth-protected-resource/mcp",
    );
    expect([...config.allowedOrigins]).toEqual([
      "https://claude.ai",
      "http://localhost:6274",
    ]);
    expect(config.rateLimitPerMinute).toBe(60);
  });

  it("always rejects the platform's own clients and adds configured ones", () => {
    const config = loadMcpConfig({
      ...base,
      MCP_REJECTED_CLIENT_IDS: "grafana",
    });
    expect([...config.rejectedClientIds].sort()).toEqual([
      "grafana",
      "home-assistant",
      "nexus-user-admin",
      "oauth2-proxy",
    ]);
  });

  it("fails at boot on missing or invalid settings, listing every problem", () => {
    expect(() => loadMcpConfig({})).toThrow(McpConfigError);
    expect(() => loadMcpConfig({})).toThrow(
      /MCP_CANONICAL_URI is required.*KEYCLOAK_ISSUER is required/,
    );
    expect(() =>
      loadMcpConfig({
        ...base,
        MCP_CANONICAL_URI: "https://mcp.example.de/mcp#x",
      }),
    ).toThrow(/query or fragment/);
    expect(() =>
      loadMcpConfig({ ...base, MCP_RATE_LIMIT_PER_MINUTE: "0" }),
    ).toThrow(/positive integer/);
    expect(() =>
      loadMcpConfig({ ...base, MCP_ALLOWED_ORIGINS: "claude.ai" }),
    ).toThrow(/MCP_ALLOWED_ORIGINS/);
  });

  it("builds the root-form PRM URL for a resource without a path", () => {
    expect(
      protectedResourceMetadataUrl(new URL("https://mcp.example.de/")),
    ).toBe("https://mcp.example.de/.well-known/oauth-protected-resource");
  });

  it("reads the spec sources with their public base paths and the exchange settings", () => {
    const config = loadMcpConfig({
      ...base,
      MCP_SPEC_SOURCES:
        "todos=http://nexus-todos:3000/openapi.json, meals=http://nexus-meals:3000/openapi.json@/api/meals2",
      MCP_CLIENT_SECRET: "s3cret",
    });
    expect(
      config.specSources.map((s) => [s.name, s.specUrl.href, s.basePath]),
    ).toEqual([
      ["todos", "http://nexus-todos:3000/openapi.json", "/api/todos"],
      ["meals", "http://nexus-meals:3000/openapi.json", "/api/meals2"],
    ]);
    expect(config.tokenEndpoint.href).toBe(
      "https://auth.example.de/realms/nexus/protocol/openid-connect/token",
    );
    expect(config.clientId).toBe("https://mcp.example.de/mcp");
    expect(config.apiAudience).toBe("nexus-api");
  });

  it("rejects malformed spec sources, a missing client secret and a base URL with a path", () => {
    expect(() =>
      loadMcpConfig({
        ...base,
        MCP_SPEC_SOURCES: "Todos=http://x/openapi.json",
      }),
    ).toThrow(/must look like name=/);
    expect(() =>
      loadMcpConfig({
        ...base,
        MCP_SPEC_SOURCES: "todos=http://x/a.json,todos=http://y/b.json",
        MCP_CLIENT_SECRET: "s",
      }),
    ).toThrow(/names "todos" twice/);
    expect(() =>
      loadMcpConfig({ ...base, MCP_SPEC_SOURCES: "todos=http://x/a.json" }),
    ).toThrow(/MCP_CLIENT_SECRET is required/);
    expect(() =>
      loadMcpConfig({ ...base, MCP_API_BASE_URL: "https://example.de/api" }),
    ).toThrow(/without a path/);
  });
});
