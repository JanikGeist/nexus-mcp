import {
  McpServer,
  fromJsonSchema,
  type ScopeChallengeHandler,
} from "@modelcontextprotocol/server";
import { identityOf } from "../auth/token-verifier";
import { READ_SCOPE } from "../config/mcp-config";
import type { AuthInfo, CallToolResult } from "@modelcontextprotocol/server";
import type { ApiToolRunner } from "../tools/api-tool-runner";
import type { ApiTool } from "../tools/openapi-tools";

export const SERVER_INFO = { name: "nexus-of-constructs", version: "1.0.0" };

/**
 * Builds the MCP server for one request (stateless serving: a fresh instance
 * per request, nothing kept in between). Tools read the caller from the
 * verified token passed through as `authInfo`. `apiTools` are the services'
 * `@McpTool` operations as currently loaded by the ToolRegistry.
 */
/** Why a tool call is refused (risk notice, unconfirmed or disconnected connection); `undefined` = go ahead. */
export type AccessCheck = (
  auth: AuthInfo | undefined,
) => Promise<string | undefined>;

export function buildMcpServer(
  apiTools: ApiTool[] = [],
  runner?: ApiToolRunner,
  access?: AccessCheck,
): McpServer {
  // Every tool, whoami included, runs only for an accepted, confirmed and
  // not disconnected connection. Without a check (unit tests) nothing is refused.
  const refusal = async (
    auth: AuthInfo | undefined,
  ): Promise<CallToolResult | undefined> => {
    const denial = access ? await access(auth) : undefined;
    return denial === undefined
      ? undefined
      : { isError: true, content: [{ type: "text", text: denial }] };
  };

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
      const refused = await refusal(ctx.http?.authInfo);
      if (refused) return refused;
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
      const readOnly = tool.method === "GET";
      const needsGrant = tool.scope !== READ_SCOPE;
      server.registerTool(
        tool.name,
        {
          description: needsGrant
            ? `${tool.description} Requires the permission ${tool.scope}; the user is asked to grant it on first use.`
            : tool.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            tool.inputSchema,
          ),
          annotations: {
            readOnlyHint: readOnly,
            ...(readOnly ? {} : { destructiveHint: tool.hints.destructive }),
            idempotentHint: tool.hints.idempotent,
            openWorldHint: false,
          },
          ...(needsGrant ? { scopeChallenge: scopeChallenge(tool.scope) } : {}),
        },
        async (args, ctx) =>
          (await refusal(ctx.http?.authInfo)) ??
          runner.run(tool, args, ctx.http?.authInfo),
      );
    }
  }

  return server;
}

/**
 * Step-up (MCP "Scope Challenge Handling"): a call to a tool whose scope the
 * token lacks is answered with HTTP 403 `insufficient_scope` before the tool
 * runs, so the client re-authorizes and the user sees the new permission on
 * the consent screen. The challenge names the tool's scope plus `nexus:read`,
 * which every request needs; clients union it with what they already hold.
 * The check before the token exchange (`exchangeScope`) stays the barrier
 * for anything that gets past this, e.g. a scope the user switched off.
 */
export function scopeChallenge(scope: string): ScopeChallengeHandler {
  return ({ authInfo }) => {
    if (authInfo === undefined || authInfo.scopes.includes(scope))
      return undefined;
    return {
      scopes: [scope, READ_SCOPE],
      errorDescription: `This action needs the permission ${scope}`,
    };
  };
}
