import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { identityOf } from "../auth/token-verifier";
import type { ApiToolRunner } from "../tools/api-tool-runner";
import type { ApiTool } from "../tools/openapi-tools";

export const SERVER_INFO = { name: "nexus-of-constructs", version: "1.0.0" };

/**
 * Builds the MCP server for one request (stateless serving: a fresh instance
 * per request, nothing kept in between). Tools read the caller from the
 * verified token passed through as `authInfo`. `apiTools` are the services'
 * `@McpTool` operations as currently loaded by the ToolRegistry.
 */
export function buildMcpServer(
  apiTools: ApiTool[] = [],
  runner?: ApiToolRunner,
): McpServer {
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

  if (runner) {
    for (const tool of apiTools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            tool.inputSchema,
          ),
          annotations: {
            readOnlyHint: tool.method === "GET",
            idempotentHint: tool.method === "GET",
            openWorldHint: false,
          },
        },
        (args, ctx) => runner.run(tool, args, ctx.http?.authInfo),
      );
    }
  }

  return server;
}
