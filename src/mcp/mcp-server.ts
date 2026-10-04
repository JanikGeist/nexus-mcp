import { McpServer } from "@modelcontextprotocol/server";
import { identityOf } from "../auth/token-verifier";

export const SERVER_INFO = { name: "nexus-of-constructs", version: "1.0.0" };

/**
 * Builds the MCP server for one request (stateless serving: a fresh instance
 * per request, nothing kept in between). Tools read the caller from the
 * verified token passed through as `authInfo`.
 */
export function buildMcpServer(): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Tools for the signed-in user's own data on Nexus of Constructs. Every tool acts as that user only.",
  });

  server.registerTool(
    "nexus.whoami",
    {
      title: "Who am I",
      description: "Shows which Nexus account this connection acts for.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (ctx) => {
      const { userId, username } = identityOf(ctx.http?.authInfo);
      return {
        content: [
          { type: "text", text: `You are connected as ${username ?? userId}.` },
        ],
      };
    },
  );

  return server;
}
