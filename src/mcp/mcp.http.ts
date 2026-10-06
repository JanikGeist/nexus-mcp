import type { INestApplication } from "@nestjs/common";
import { Logger } from "@nestjs/common";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Express, RequestHandler } from "express";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { TokenVerifier, identityOf } from "../auth/token-verifier";
import { ConnectionsService } from "../connections/connections.service";
import { bearerAuth, type AuthenticatedRequest } from "../http/bearer-auth";
import { originGuard } from "../http/origin-guard";
import { protectedResourceMetadata } from "../http/protected-resource-metadata";
import { RateLimiter, rateLimit } from "../http/rate-limit";
import { buildMcpServer } from "./mcp-server";
import { ToolRegistry } from "../tools/tool-registry";
import { ApiToolRunner } from "../tools/api-tool-runner";
import { AccessService } from "../connections/access.service";

/** The MCP endpoint's path: the canonical URI is `https://mcp.<domain>/mcp`. */
export const MCP_PATH = "/mcp";

/**
 * Mounts the MCP endpoint and its discovery document on the underlying
 * Express app, before Nest's own routes. Kept outside Nest's controller
 * pipeline because the SDK handler writes the (possibly streamed) response
 * itself, and the auth challenges need exact control over status and headers.
 */
export function mountMcp(app: INestApplication): void {
  const config = app.get<McpConfig>(MCP_CONFIG);
  const verifier = app.get(TokenVerifier);
  const connections = app.get(ConnectionsService);
  const logger = new Logger("Mcp");
  const express = app.getHttpAdapter().getInstance() as Express;

  // Default response mode ("auto"): plain JSON unless a tool emits something
  // before its result, then SSE (Traefik's router has a flushInterval for that).
  const registry = app.get(ToolRegistry);
  const runner = app.get(ApiToolRunner);
  const accessService = app.get(AccessService);
  const access = async (auth: AuthInfo | undefined) => {
    if (!auth) return "The request was not authenticated.";
    return accessService.denial(identityOf(auth).userId, auth.clientId);
  };
  const handler = createMcpHandler(
    () => buildMcpServer(registry.tools(), runner, access),
    {
      onerror: (err) => logger.warn(`MCP request rejected: ${err.message}`),
    },
  );
  const serve = toNodeHandler(handler, {
    onerror: (err) => logger.error(`MCP handler failed: ${err.message}`),
  });

  const recordConnection: RequestHandler = (req, _res, next) => {
    const auth = (req as AuthenticatedRequest).auth;
    connections
      .touch(identityOf(auth).userId, auth.clientId)
      .then(() => next(), next);
  };

  const metadata = protectedResourceMetadata(config);
  express.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, metadata);
  express.get("/.well-known/oauth-protected-resource", metadata);

  express.all(
    MCP_PATH,
    originGuard(config.allowedOrigins),
    bearerAuth(verifier, config),
    rateLimit(new RateLimiter(config.rateLimitPerMinute)),
    recordConnection,
    (req, res) => void serve(req, res),
  );
}
