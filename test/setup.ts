// AuthzModule needs the client secret at boot when the service calls others
// (callsServices); unit tests replace ServiceTokenClient (TKT-125).
process.env["OIDC_CLIENT_SECRET"] = "test-client-secret";
// loadMcpConfig validates these when the app boots (e2e tests boot AppModule).
process.env["MCP_CANONICAL_URI"] = "https://mcp.nexus.test/mcp";
process.env["KEYCLOAK_ISSUER"] = "https://auth.nexus.test/realms/nexus";
process.env["MCP_ALLOWED_ORIGINS"] = "https://claude.ai";
process.env["MCP_API_BASE_URL"] = "https://nexus.test";
// MessagingModule validates this at boot. Port 1 refuses at once, so the
// background connection fails fast instead of reaching a real broker.
process.env["AMQP_URL"] = "amqp://mcp:test@127.0.0.1:1/nexus";
// Lets AuthzModule boot; specs that send an identity replace OIDC_CONFIG with
// createTestOidc() from @nexusofconstructs/authz/testing (TKT-126).
process.env["OIDC_ISSUER"] = "http://auth.test/realms/nexus";
process.env["OIDC_JWKS_URL"] =
  "http://keycloak.test/realms/nexus/protocol/openid-connect/certs";
// mcp-gate's own database user (TKT-130); gate tests replace GateApprovals.
process.env["MCP_GATE_DATABASE_URL"] =
  "mysql://nexus_mcp_gate:test@127.0.0.1:1/nexus_mcp";
