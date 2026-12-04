import { Injectable } from "@nestjs/common";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Approval } from "@prisma/client";
import { ActivityService } from "../connections/activity.service";
import type { ApiTool } from "../tools/openapi-tools";
import { ToolRegistry } from "../tools/tool-registry";
import {
  DECISION_WAIT_MS,
  RETRY_WAIT_MS,
  refusal,
  refuse,
  type ApprovalGate,
  type GateOptions,
} from "./approval-flow";
import {
  ApprovalService,
  BULK_WRITE_LIMIT,
  BULK_WRITE_WINDOW_MS,
  TooManyPendingError,
} from "./approval.service";

/**
 * Guard against a runaway or injected AI client changing many things in a
 * row (TKT-170): once a client made BULK_WRITE_LIMIT successful non-sensitive
 * writes within BULK_WRITE_WINDOW_MS, the next write needs the user's OK. The
 * OK lets it carry on for the next window; the writes are counted from the
 * activity log (a soft limit: a burst of concurrent calls can overshoot by a
 * call or two). Enforced here only, mcp-gate doesn't see it.
 */
@Injectable()
export class BulkWriteGuard {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly activity: ActivityService,
    private readonly registry: ToolRegistry,
  ) {}

  /** `undefined`: the call may run. Otherwise what to answer instead (or run, once approved). */
  async gate(
    userId: string,
    auth: AuthInfo,
    tool: ApiTool,
    options: GateOptions,
  ): Promise<ApprovalGate | undefined> {
    if (tool.method === "GET" || tool.sensitive) return undefined;

    // An approved (and so used) one lets the client carry on for a window.
    const approved = await this.approvals.lastBulkUnlock(userId, auth.clientId);
    const windowStart = new Date(
      this.approvals.now().getTime() - BULK_WRITE_WINDOW_MS,
    );
    const since = approved && approved > windowStart ? approved : windowStart;
    const recent = await this.activity.recentTools(
      userId,
      auth.clientId,
      since,
      this.writeTools(),
    );
    if (recent.length < BULK_WRITE_LIMIT) return undefined;

    if (options.retried) {
      const latest = await this.approvals.findLatestBulk(userId, auth.clientId);
      if (latest && latest.status !== "PENDING") return this.answer(latest);
    }
    let approval = await this.approvals.findLiveBulk(userId, auth.clientId);
    if (approval?.status === "APPROVED") return this.claim(approval);
    if (!approval) {
      try {
        approval = await this.approvals.createBulk(
          userId,
          auth.clientId,
          recent,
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
        message: `This chat changed ${recent.length} items in the last ${BULK_WRITE_WINDOW_MS / 60_000} minutes. Nexus needs your OK before it makes more changes. Review it and approve or deny it on this page.`,
      };
    }
    const decided = await this.approvals.waitForDecision(
      approval.id,
      options.retried ? RETRY_WAIT_MS : DECISION_WAIT_MS,
      options.signal,
    );
    if (decided?.status === "PENDING") {
      return refuse(
        `Approval needed: this chat changed ${recent.length} items in the last ${BULK_WRITE_WINDOW_MS / 60_000} minutes, so the user has to approve more changes at ${url} (within 5 minutes). Tell them, then call this tool again with the same arguments.`,
        "APPROVAL_NEEDED",
      );
    }
    return decided ? this.answer(decided) : refusal("CANCELLED");
  }

  private answer(approval: Approval): Promise<ApprovalGate> | ApprovalGate {
    switch (approval.status) {
      case "APPROVED":
        return this.claim(approval);
      case "USED":
        // Used by an earlier call of this chat: it may carry on.
        return { kind: "proceed" };
      default:
        return refusal(approval.status);
    }
  }

  private async claim(approval: Approval): Promise<ApprovalGate> {
    const claimed = await this.approvals.claim(approval.id, undefined);
    if (!claimed) {
      return refuse(
        "This approval was already used or has expired, so nothing more was done. Ask the user whether to try again.",
        "DENIED",
      );
    }
    return { kind: "proceed" };
  }

  /** The non-sensitive write tools: what counts towards the limit. */
  private writeTools(): string[] {
    return this.registry
      .tools()
      .filter((tool) => tool.method !== "GET" && !tool.sensitive)
      .map((tool) => tool.name);
  }
}
