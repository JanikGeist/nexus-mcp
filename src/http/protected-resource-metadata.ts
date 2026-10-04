import type { RequestHandler } from "express";
import { READ_SCOPE, type McpConfig } from "../config/mcp-config";

/**
 * RFC 9728 Protected Resource Metadata: tells an MCP client which
 * authorization server issues tokens for this resource and which scope to ask
 * for. Served at the path-inserted URL (`/.well-known/oauth-protected-resource/mcp`)
 * and at the root form for clients that only try that one.
 */
export function protectedResourceMetadata(config: McpConfig): RequestHandler {
  const body = {
    resource: config.canonicalUri.href,
    authorization_servers: [config.issuer],
    scopes_supported: [READ_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Nexus of Constructs",
  };
  return (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=3600");
    // Read by browser-based clients during discovery; carries nothing secret.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(body);
  };
}
