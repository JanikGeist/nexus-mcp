import {
  McpConfigError,
  loadMcpConfig,
  protectedResourceMetadataUrl,
} from "../../src/config/mcp-config";

const base = {
  MCP_CANONICAL_URI: "https://mcp.example.de/mcp",
  KEYCLOAK_ISSUER: "https://auth.example.de/realms/nexus/",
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
});
