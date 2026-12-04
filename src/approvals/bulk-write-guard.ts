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

interface Admission {
  at: number;
  tool: string;
}

/** What the locked step decided: the call may run, or the user has to OK it first. */
type Step =
  | { kind: "admitted" }
  | { kind: "ask"; approval: Approval; recent: number }
  | { kind: "refused"; message: string };

/**
 * Guard against a runaway or injected AI client changing many things in a
 * row (TKT-170): once a client made BULK_WRITE_LIMIT successful non-sensitive
 * writes within BULK_WRITE_WINDOW_MS, the next write needs the user's OK. The
 * OK lets it carry on for the next window.
 *
 * The activity log is written after a call finishes, so a parallel batch
 * would all be counted as zero. Calls are therefore also counted when they are
 * admitted (in memory, per user and client, under a lock), and the count is
 * the larger of the two. The in-memory part is per nexus-mcp process (with
 * several replicas the limit degrades to the log's count) and counts a write
 * that later failed too. Enforced here only, mcp-gate doesn't see it.
 */
@Injectable()
export class BulkWriteGuard {
  /** When each client's writes were admitted, within the window. */
  private readonly admitted = new Map<string, Admission[]>();
  /** The tail of each client's queue of locked steps. */
  private readonly locks = new Map<string, Promise<void>>();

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
    const key = `${userId}\u0000${auth.clientId}`;

    // The client's retry after the page: a refusal it got is final. A USED
    // approval never waives the guard (the client controls this flag); the
    // window after one is handled by the count below.
    if (options.retried) {
      const latest = await this.approvals.findLatestBulk(userId, auth.clientId);
      if (
        latest &&
        ["DENIED", "EXPIRED", "CANCELLED"].includes(latest.status)
      ) {
        return refusal(latest.status);
      }
    }

    const step = await this.locked(key, () =>
      this.check(key, userId, auth.clientId, tool.name),
    );
    if (step.kind === "admitted") return undefined;
    if (step.kind === "refused") return refuse(step.message, "APPROVAL_NEEDED");

    const { approval, recent } = step;
    if (approval.status === "APPROVED") {
      return this.claim(key, userId, auth.clientId, tool.name, approval);
    }
    const minutes = BULK_WRITE_WINDOW_MS / 60_000;
    const url = this.approvals.pageUrl(approval.id);
    if (options.urlElicitation && !options.retried) {
      return {
        kind: "elicit",
        url,
        message: `This chat changed ${recent} items in the last ${minutes} minutes. Nexus needs your OK before it makes more changes. Review it and approve or deny it on this page.`,
      };
    }
    const decided = await this.approvals.waitForDecision(
      approval.id,
      options.retried ? RETRY_WAIT_MS : DECISION_WAIT_MS,
      options.signal,
    );
    if (decided?.status === "PENDING") {
      return refuse(
        `Approval needed: this chat changed ${recent} items in the last ${minutes} minutes, so the user has to approve more changes at ${url} (within 5 minutes). Tell them, then call this tool again with the same arguments.`,
        "APPROVAL_NEEDED",
      );
    }
    if (!decided) return refusal("CANCELLED");
    if (decided.status === "APPROVED" || decided.status === "USED") {
      return this.claim(key, userId, auth.clientId, tool.name, decided);
    }
    return refusal(decided.status);
  }

  /**
   * Counts and decides in one step per client, so parallel calls see each
   * other: below the limit the call is admitted (and counted at once),
   * otherwise they all share one approval.
   */
  private async check(
    key: string,
    userId: string,
    clientId: string,
    toolName: string,
  ): Promise<Step> {
    const now = this.approvals.now().getTime();
    const unlocked = await this.approvals.lastBulkUnlock(userId, clientId);
    const since = Math.max(
      now - BULK_WRITE_WINDOW_MS,
      unlocked?.getTime() ?? 0,
    );
    const logged = await this.activity.recentTools(
      userId,
      clientId,
      new Date(since),
      this.writeTools(),
    );
    const mine = (this.admitted.get(key) ?? []).filter((a) => a.at >= since);
    const count = Math.max(logged.length, mine.length);
    if (count < BULK_WRITE_LIMIT) {
      this.admitted.set(key, [...mine, { at: now, tool: toolName }]);
      return { kind: "admitted" };
    }
    this.admitted.set(key, mine);

    let approval = await this.approvals.findLiveBulk(userId, clientId);
    if (!approval) {
      try {
        approval = await this.approvals.createBulk(
          userId,
          clientId,
          logged.length >= mine.length ? logged : mine.map((a) => a.tool),
        );
      } catch (err) {
        if (err instanceof TooManyPendingError) {
          return { kind: "refused", message: err.message };
        }
        throw err;
      }
    }
    return { kind: "ask", approval, recent: count };
  }

  /** Claims the approval; losing the claim to a parallel call is fine while its window is open. */
  private async claim(
    key: string,
    userId: string,
    clientId: string,
    toolName: string,
    approval: Approval,
  ): Promise<ApprovalGate> {
    const claimed =
      approval.status === "APPROVED"
        ? await this.approvals.claim(approval.id, undefined)
        : undefined;
    const open =
      claimed !== undefined ||
      (await this.approvals.lastBulkUnlock(userId, clientId)) !== null;
    if (!open) {
      return refuse(
        "This approval was already used or has expired, so nothing more was done. Ask the user whether to try again.",
        "DENIED",
      );
    }
    const mine = this.admitted.get(key) ?? [];
    this.admitted.set(key, [
      ...mine,
      { at: this.approvals.now().getTime(), tool: toolName },
    ]);
    return { kind: "proceed" };
  }

  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => (release = resolve));
    const queued = previous.then(() => tail);
    this.locks.set(key, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === queued) this.locks.delete(key);
    }
  }

  /** The non-sensitive write tools: what counts towards the limit. */
  private writeTools(): string[] {
    return this.registry
      .tools()
      .filter((tool) => tool.method !== "GET" && !tool.sensitive)
      .map((tool) => tool.name);
  }
}
