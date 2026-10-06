import type { RequestHandler } from "express";

/** Request headers a browser-based MCP client sends (MCP Streamable HTTP, 2025-11-25 and 2026-07-28). */
const ALLOWED_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "mcp-method",
  "mcp-name",
].join(", ");

/** Response headers the client must be able to read (the 401 challenge points to the PRM). */
const EXPOSED_HEADERS = ["www-authenticate", "mcp-session-id"].join(", ");

/**
 * DNS-rebinding protection and CORS for /mcp. A request that carries an
 * `Origin` not on the allowlist gets 403 before anything else runs (MCP
 * transport spec); requests without `Origin` (native clients, server-side
 * connectors) pass. Allowed origins get CORS headers, never with credentials:
 * the only credential here is the bearer token. Preflights end here, before
 * authentication.
 */
export function originGuard(
  allowedOrigins: ReadonlySet<string>,
): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin)) {
        res.status(403).json({ error: "origin_not_allowed" });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }
    if (req.method === "OPTIONS") {
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, DELETE, OPTIONS",
      );
      res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}
