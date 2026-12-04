import { Injectable } from "@nestjs/common";
import type { AuthInfo, CallToolResult } from "@modelcontextprotocol/server";
import type { Approval } from "@prisma/client";
import type { ActivityOutcome } from "../connections/activity.service";
import { ApiToolRunner } from "../tools/api-tool-runner";
import type { ApiTool, ToolPreview } from "../tools/openapi-tools";
import {
  ApprovalService,
  TooManyPendingError,
  fillPreview,
  previewPaths,
} from "./approval.service";

/** How long a tool call waits for the user's decision before answering "approval needed". */
export const DECISION_WAIT_MS = 25_000;
/** After the client sent the user to the page (URL elicitation), a short last look. */
export const RETRY_WAIT_MS = 5_000;

export type ApprovalGate =
  /** Approved and claimed: run with these (stored) arguments. */
  | { kind: "run"; args: Record<string, unknown> }
  /** The bulk-write guard let the call through (approved): run it as the client sent it. */
  | { kind: "proceed" }
  /** Not (yet) allowed: answer the model with this. */
  | { kind: "result"; result: CallToolResult; outcome: ActivityOutcome }
  /** The client can open the approval page itself (URL-mode elicitation). */
  | { kind: "elicit"; url: string; message: string };

export interface GateOptions {
  /** The client declared URL-mode elicitation on this request. */
  urlElicitation: boolean;
  /** This is the retry after an elicitation (the request carries input responses). */
  retried: boolean;
  /** The client's request was cancelled or its connection closed. */
  signal?: AbortSignal;
}

/**
 * What happens when an AI client calls a sensitive tool: the call needs the
 * user's approval for exactly these arguments. A retry finds the approval of
 * the same call; an approved one is claimed once and the call runs from the
 * stored arguments, never from the new request.
 */
@Injectable()
export class ApprovalFlow {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly runner: ApiToolRunner,
  ) {}

  async gate(
    userId: string,
    auth: AuthInfo,
    tool: ApiTool,
    args: Record<string, unknown>,
    options: GateOptions,
  ): Promise<ApprovalGate> {
    // The client's retry after it sent the user to the approval page: answer
    // from that approval (denied, expired, approved or still waiting). Any
    // other call never reuses a finished approval; it asks the user anew.
    if (options.retried) {
      const latest = await this.approvals.findLatest(
        userId,
        auth.clientId,
        tool,
        args,
      );
      if (latest && latest.status !== "PENDING")
        return this.answer(tool, latest);
    }

    let approval = await this.approvals.findLive(
      userId,
      auth.clientId,
      tool,
      args,
    );
    if (approval?.status === "APPROVED") return this.claim(tool, approval);

    if (!approval) {
      const items = await this.readItems(tool, args, auth);
      // Nothing to ask the user about (e.g. a retry after it was deleted).
      const gone = goneItems(tool, args, items);
      if (gone) return refuse(gone, "API_ERROR");
      const titleField = tool.preview?.title ?? "";
      const titles = items.flatMap((item) => {
        const title = item?.[titleField];
        return typeof title === "string" || typeof title === "number"
          ? [String(title)]
          : [];
      });
      const consequence = await this.readConsequence(tool, args, auth);
      try {
        approval = await this.approvals.create(
          userId,
          auth.clientId,
          tool,
          args,
          titles,
          ...(consequence ? [consequence] : []),
        );
      } catch (err) {
        if (err instanceof TooManyPendingError) {
          return refuse(err.message, "APPROVAL_NEEDED");
        }
        throw err;
      }
    }

    const url = this.approvals.pageUrl(approval.id);
    if (options.urlElicitation && !options.retried) {
      return {
        kind: "elicit",
        url,
        message: `Nexus needs your OK before ${tool.name} runs. Review it and approve or deny it on this page.`,
      };
    }

    const decided = await this.approvals.waitForDecision(
      approval.id,
      options.retried ? RETRY_WAIT_MS : DECISION_WAIT_MS,
      options.signal,
    );
    if (decided?.status === "PENDING") {
      return refuse(
        `Approval needed: the user has to approve this action at ${url} (within 5 minutes). Tell them, then call this tool again with exactly the same arguments.`,
        "APPROVAL_NEEDED",
      );
    }
    return decided ? this.answer(tool, decided) : refusal("CANCELLED");
  }

  /** The answer for an approval the user already decided (or that ran out). */
  private answer(
    tool: ApiTool,
    approval: Approval,
  ): Promise<ApprovalGate> | ApprovalGate {
    switch (approval.status) {
      case "APPROVED":
        return this.claim(tool, approval);
      case "USED":
        // Claimed, but mcp-gate never let the request through: it didn't run.
        if (approval.gateConsumedAt === null) {
          return refuse(
            "The approved action did not go through, so nothing was done. Ask the user to approve it again, then call this tool again.",
            "DENIED",
          );
        }
        return refuse(
          "This action was already carried out after the user approved it. Nothing more was done.",
          "DENIED",
        );
      default:
        return refusal(approval.status);
    }
  }

  /**
   * Claims the approval and records the fingerprint of the request its stored
   * arguments make, which mcp-gate then lets through once.
   */
  private async claim(
    tool: ApiTool,
    approval: Approval,
  ): Promise<ApprovalGate> {
    const args = await this.approvals.claim(
      approval.id,
      this.runner.fingerprint(tool, approval.args as Record<string, unknown>),
    );
    if (!args) {
      return refuse(
        "This approval was already used or has expired, so nothing more was done. Ask the user whether to try again.",
        "DENIED",
      );
    }
    return { kind: "run", args };
  }

  /**
   * The items the call affects, as the service has them (one, or one per
   * element of a list preview): `null` = gone, `undefined` = unknown.
   */
  private async readItems(
    tool: ApiTool,
    args: Record<string, unknown>,
    auth: AuthInfo,
  ): Promise<Array<Record<string, unknown> | null | undefined>> {
    if (!tool.preview) return [undefined];
    let paths: string[];
    try {
      paths = previewPaths(tool.preview, args);
    } catch {
      return [undefined];
    }
    return Promise.all(paths.map((path) => this.runner.readItem(path, auth)));
  }

  /** The side effect worth telling the user, read like the item (best effort). */
  private async readConsequence(
    tool: ApiTool,
    args: Record<string, unknown>,
    auth: AuthInfo,
  ): Promise<string | undefined> {
    const consequence = tool.preview?.consequence;
    if (!consequence) return undefined;
    let path: string;
    try {
      path = fillPreview(consequence.path, args);
    } catch {
      return undefined;
    }
    const result = await this.runner.readItem(path, auth);
    return consequenceText(consequence, result?.[consequence.count]);
  }
}

/** `{count}` filled into the consequence text, or `undefined` for none (or a count of 0). */
export function consequenceText(
  consequence: NonNullable<ToolPreview["consequence"]>,
  value: unknown,
): string | undefined {
  const count = typeof value === "number" ? value : Number.NaN;
  if (!Number.isInteger(count) || count <= 0) return undefined;
  return consequence.text.replace("{count}", String(count));
}

/** The refusal when items the call affects don't exist, or `undefined` if all are there. */
function goneItems(
  tool: ApiTool,
  args: Record<string, unknown>,
  items: Array<Record<string, unknown> | null | undefined>,
): string | undefined {
  const list = tool.preview?.list;
  if (!list) {
    return items[0] === null
      ? "That item doesn't exist (anymore), so there is nothing to approve or do."
      : undefined;
  }
  const ids = args[list] as unknown[];
  const missing = ids.filter((_id, index) => items[index] === null);
  if (missing.length === 0) return undefined;
  return `These ${list} don't exist (anymore): ${missing.map(String).join(", ")}. Nothing was asked or done; call again without them if the rest should go.`;
}

/** The answer for a DENIED, EXPIRED or CANCELLED approval. */
export function refusal(status: string): ApprovalGate {
  return status === "DENIED"
    ? refuse(
        "The user denied this action, so nothing was done. Don't try it again unless they ask you to.",
        "DENIED",
      )
    : refuse(
        "This approval expired or was cancelled, so nothing was done. Ask the user whether to try again.",
        "DENIED",
      );
}

export function refuse(
  message: string,
  outcome: ActivityOutcome,
): ApprovalGate {
  return {
    kind: "result",
    outcome,
    result: { isError: true, content: [{ type: "text", text: message }] },
  };
}
