import { McpConfigError } from "../../src/config/mcp-config";
import { loadGateConfig } from "../../src/gate/gate-config";

const env = {
  KEYCLOAK_ISSUER: "https://auth.nexus.test/realms/nexus/",
  MCP_CANONICAL_URI: "https://mcp.nexus.test/mcp",
  MCP_API_BASE_URL: "https://nexus.test",
  MCP_SPEC_SOURCES: "todos=http://nexus-todos:3000/openapi.json",
  MCP_GATE_DATABASE_URL: "mysql://nexus_mcp_gate:pw@mysql:3306/nexus_mcp",
};

describe("loadGateConfig", () => {
  it("reads the gate's settings, without a client secret", () => {
    const config = loadGateConfig(env);
    expect(config).toMatchObject({
      issuer: "https://auth.nexus.test/realms/nexus",
      apiAudience: "nexus-api",
      clientId: "https://mcp.nexus.test/mcp",
      specRefreshMs: 300_000,
      databaseUrl: "mysql://nexus_mcp_gate:pw@mysql:3306/nexus_mcp",
    });
    expect(config.jwksUrl.href).toBe(
      "https://auth.nexus.test/realms/nexus/protocol/openid-connect/certs",
    );
    expect(config.specSources.map((s) => s.name)).toEqual(["todos"]);
  });

  it("treats compose's empty values as unset", () => {
    const config = loadGateConfig({
      ...env,
      MCP_API_AUDIENCE: "",
      MCP_CLIENT_ID: "",
      KEYCLOAK_JWKS_URL: "",
    });
    expect(config.apiAudience).toBe("nexus-api");
    expect(config.clientId).toBe("https://mcp.nexus.test/mcp");
    expect(config.jwksUrl.pathname).toMatch(/\/certs$/);
  });

  it.each([
    ["no database URL", { MCP_GATE_DATABASE_URL: undefined }],
    [
      "a database URL that isn't MySQL",
      { MCP_GATE_DATABASE_URL: "postgres://x" },
    ],
    [
      "no client id",
      { MCP_CANONICAL_URI: undefined, MCP_CLIENT_ID: undefined },
    ],
    ["an API base with a path", { MCP_API_BASE_URL: "https://nexus.test/api" }],
    ["no issuer", { KEYCLOAK_ISSUER: undefined }],
    ["a bad refresh interval", { MCP_SPEC_REFRESH_SECONDS: "0" }],
  ])("fails at boot with %s", (_case, change) => {
    expect(() => loadGateConfig({ ...env, ...change })).toThrow(McpConfigError);
  });
});
