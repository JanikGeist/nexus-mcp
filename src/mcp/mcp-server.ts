import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  fromJsonSchema,
  inputRequired,
  type CallToolResult,
  type ScopeChallengeHandler,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { identityOf } from "../auth/token-verifier";
import { READ_SCOPE } from "../config/mcp-config";
import type { Denial } from "../connections/access.service";
import type { ApprovalGate, GateOptions } from "../approvals/approval-flow";
import type { ActivityOutcome } from "../connections/activity.service";
import { framed, type ApiToolRunner } from "../tools/api-tool-runner";
import { SERVER_INSTRUCTIONS, dateContext, writePermissions } from "./whoami";
import type { ApiTool } from "../tools/openapi-tools";
import { outputValidator } from "../tools/output-schema";

export const SERVER_INFO = { name: "nexus-of-constructs", version: "1.0.0" };

/**
 * What the Connected AI page decides about calls of this request's caller
 * (bound to the verified token in mcp.http). Without hooks (unit tests)
 * nothing is refused and nothing is recorded.
 */
export interface ToolHooks {
  /** Why a call needing `scope` is refused (terms, unconfirmed, disconnected, switched off). */
  denial(scope: string): Promise<Denial | undefined>;
  /** The user switched this permission off: no step-up challenge for it. */
  switchedOff(scope: string): Promise<boolean>;
  /** One activity-log row; must not throw. */
  record(tool: string, outcome: ActivityOutcome, status?: number): void;
  /** Sensitive tools: the user's approval of exactly these arguments. */
  approve(
    tool: ApiTool,
    args: Record<string, unknown>,
    options: GateOptions,
  ): Promise<ApprovalGate>;
  /**
   * Other write tools: `undefined` unless the client made too many changes in
   * a row and the user has to OK more (bulk-write guard).
   */
  bulkGuard?(
    tool: ApiTool,
    options: GateOptions,
  ): Promise<ApprovalGate | undefined>;
}

/**
 * Builds the MCP server for one request (stateless serving: a fresh instance
 * per request, nothing kept in between). Tools read the caller from the
 * verified token passed through as `authInfo`. `apiTools` are the services'
 * `@McpTool` operations as currently loaded by the ToolRegistry.
 */
export function buildMcpServer(
  apiTools: ApiTool[] = [],
  runner?: ApiToolRunner,
  hooks?: ToolHooks,
): McpServer {
  // Every tool, whoami included, runs only when the page allows it, and every
  // call (refused ones too) leaves an activity row.
  const refusal = async (
    tool: string,
    scope: string,
  ): Promise<CallToolResult | undefined> => {
    const denial = hooks ? await hooks.denial(scope) : undefined;
    if (denial === undefined) return undefined;
    hooks?.record(tool, denial.outcome);
    return { isError: true, content: [{ type: "text", text: denial.message }] };
  };

  const server = new McpServer(SERVER_INFO, {
    instructions: SERVER_INSTRUCTIONS,
  });
  // The SDK refuses a result without `structuredContent` for a tool that has
  // an output schema. The runner checks every result against the schema itself
  // and, if it doesn't conform, sends text only (never an invalid structured
  // result), so the SDK's own check, which would turn that into a protocol
  // error, is switched off. tools.e2e pins this against SDK upgrades.
  (
    server as unknown as { validateToolOutput: () => Promise<void> }
  ).validateToolOutput = async () => undefined;

  server.registerTool(
    "nexus_whoami",
    {
      title: "Who am I",
      description:
        "Shows which Nexus account this connection acts for, today's date, weekday and ISO week in Europe/Berlin, and the write permissions this connection has switched on. Call it before resolving relative dates.",
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (ctx) => {
      const refused = await refusal("nexus_whoami", READ_SCOPE);
      if (refused) return refused;
      hooks?.record("nexus_whoami", "OK");
      const { userId, username } = identityOf(ctx.http?.authInfo);
      // What the AI can actually do: the token's write scopes minus the ones
      // the user switched off on the Connected AI page.
      const granted = writePermissions(ctx.http?.authInfo?.scopes ?? []);
      const switchedOff = await Promise.all(
        granted.map((scope) => hooks?.switchedOff(scope) ?? false),
      );
      return framed("nexus_whoami", {
        username: username ?? userId,
        ...dateContext(new Date()),
        writePermissions: granted.filter((_scope, i) => !switchedOff[i]),
      });
    },
  );

  if (runner) {
    for (const tool of apiTools) {
      const readOnly = tool.method === "GET";
      const needsGrant = tool.scope !== READ_SCOPE;
      const output = outputValidator(tool);
      server.registerTool(
        tool.name,
        {
          description: needsGrant
            ? `${tool.description} Requires the permission ${tool.scope}; the user is asked to grant it on first use.`
            : tool.description,
          inputSchema: recordingInvalid(
            fromJsonSchema<Record<string, unknown>>(tool.inputSchema),
            () => hooks?.record(tool.name, "INVALID_INPUT"),
          ),
          ...(output ? { outputSchema: output } : {}),
          annotations: {
            readOnlyHint: readOnly,
            ...(readOnly ? {} : { destructiveHint: tool.hints.destructive }),
            idempotentHint: tool.hints.idempotent,
            openWorldHint: false,
          },
          ...(needsGrant
            ? { scopeChallenge: scopeChallenge(tool.scope, tool.name, hooks) }
            : {}),
        },
        async (args, ctx) => {
          const refused = await refusal(tool.name, tool.scope);
          if (refused) return refused;
          let callArgs = args;
          // 2026-07-28 clients declare capabilities per request; 2025-era
          // (stateless) requests carry none, so they get the text fallback.
          const envelope = ctx.mcpReq.envelope as
            | Record<string, { elicitation?: { url?: unknown } } | undefined>
            | undefined;
          const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
          const gateOptions: GateOptions = {
            urlElicitation: capabilities?.elicitation?.url !== undefined,
            retried: ctx.mcpReq.inputResponses?.["approval"] !== undefined,
            signal: ctx.mcpReq.signal,
          };
          // The answer to give instead of running, if the gate says so.
          const stop = (gate: ApprovalGate) => {
            if (gate.kind === "result") {
              hooks?.record(tool.name, gate.outcome);
              return gate.result;
            }
            if (gate.kind === "elicit") {
              hooks?.record(tool.name, "APPROVAL_NEEDED");
              return inputRequired({
                inputRequests: {
                  approval: inputRequired.elicitUrl({
                    message: gate.message,
                    url: gate.url,
                  }),
                },
              });
            }
            return undefined;
          };
          if (tool.sensitive) {
            if (!hooks) {
              return {
                isError: true,
                content: [
                  { type: "text", text: "Approvals are not available." },
                ],
              };
            }
            const gate = await hooks.approve(tool, args, gateOptions);
            const answer = stop(gate);
            if (answer) return answer;
            // The decision may have taken a while: check the page again.
            const refusedNow = await refusal(tool.name, tool.scope);
            if (refusedNow) return refusedNow;
            if (gate.kind === "run") callArgs = gate.args;
          } else if (tool.method !== "GET" && hooks?.bulkGuard) {
            const gate = await hooks.bulkGuard(tool, gateOptions);
            if (gate) {
              const answer = stop(gate);
              if (answer) return answer;
              const refusedNow = await refusal(tool.name, tool.scope);
              if (refusedNow) return refusedNow;
            }
          }
          const run = await runner.run(tool, callArgs, ctx.http?.authInfo);
          hooks?.record(tool.name, run.outcome, run.status);
          return run.result;
        },
      );
    }
  }

  return server;
}

/**
 * The SDK rejects input that doesn't match the schema before the tool runs;
 * this lets the activity log see those calls too.
 */
function recordingInvalid<T>(
  schema: StandardSchemaWithJSON<T, T>,
  onInvalid: () => void,
): StandardSchemaWithJSON<T, T> {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      validate: (value: unknown) => {
        const result = standard.validate(value);
        const check = (r: Awaited<typeof result>) => {
          if (r.issues) onInvalid();
          return r;
        };
        return result instanceof Promise ? result.then(check) : check(result);
      },
    },
  };
}

/**
 * Step-up (MCP "Scope Challenge Handling"): a call to a tool whose scope the
 * token lacks is answered with HTTP 403 `insufficient_scope` before the tool
 * runs, so the client re-authorizes and the user sees the new permission on
 * the consent screen. The challenge names the tool's scope plus `nexus:read`,
 * which every request needs; clients union it with what they already hold.
 * A permission the user switched off is never asked for: the tool then runs
 * into the access check and is refused with a clear message instead (Keycloak
 * would grant the scope again from the stored consent). The check before the
 * token exchange (`exchangeScope`) stays the barrier for anything that gets past.
 */
export function scopeChallenge(
  scope: string,
  tool?: string,
  hooks?: ToolHooks,
): ScopeChallengeHandler {
  return async ({ authInfo }) => {
    if (authInfo === undefined || authInfo.scopes.includes(scope))
      return undefined;
    if (hooks && (await hooks.switchedOff(scope))) return undefined;
    if (tool) hooks?.record(tool, "PERMISSION_MISSING");
    // The request is a new authorization, not an addition: name what the
    // client already holds (that the user hasn't switched off) as well, or a
    // client that replaces its scopes drops them.
    const held: string[] = [];
    for (const other of authInfo.scopes) {
      if (!other.endsWith(":write") || other === scope) continue;
      if (hooks && (await hooks.switchedOff(other))) continue;
      held.push(other);
    }
    return {
      scopes: [scope, READ_SCOPE, ...held.sort()],
      errorDescription: `This action needs the permission ${scope}`,
    };
  };
}
