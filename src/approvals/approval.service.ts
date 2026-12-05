import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import type { Approval, Prisma } from "@prisma/client";
import { OutboxService } from "@nexusofconstructs/messaging";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PrismaService } from "../prisma/prisma.service";
import { hostOf } from "../connections/client-host";
import { SEND_NOTIFICATION_COMMAND } from "../connections/notification-command";
import { ToolRegistry } from "../tools/tool-registry";
import { assertSafeSegment } from "../tools/api-tool-runner";
import type { ApiTool, ToolPreview } from "../tools/openapi-tools";
import { argsHash } from "./canonical";
import { RealtimePublisher } from "./realtime.publisher";

export const APPROVAL_STATUSES = [
  "PENDING",
  "APPROVED",
  "DENIED",
  "EXPIRED",
  "USED",
  "CANCELLED",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** How long the user has to decide, and the agent to retry after an approval. */
export const APPROVAL_TTL_MS = 5 * 60 * 1000;
/** More waiting approvals than this per user is refused (no notification floods). */
export const MAX_PENDING = 5;
/**
 * A waiting call is woken in-process by the decision; this slow poll is the
 * fallback for a decision another nexus-mcp process made.
 */
export const DECISION_POLL_MS = 5_000;

/**
 * The bulk-write guard's approvals are rows of this pseudo tool: the user is
 * asked once to let an AI client carry on changing things after it made
 * BULK_WRITE_LIMIT writes within BULK_WRITE_WINDOW_MS.
 */
export const BULK_WRITE_TOOL = "_bulk_write";
export const BULK_WRITE_LIMIT = 10;
export const BULK_WRITE_WINDOW_MS = 2 * 60 * 1000;

export class TooManyPendingError extends Error {
  constructor() {
    super(
      `There are already ${MAX_PENDING} actions waiting for the user's approval. Ask them to decide those first.`,
    );
  }
}

/** An approval as the Connected AI page shows it. */
export interface ApprovalView {
  id: string;
  tool: string;
  clientId: string;
  clientHost: string;
  /** What the AI sent, shown as plain text and labelled as such. */
  args: Record<string, unknown>;
  /**
   * What the page reads (with the user's session) to show the real item:
   * `url` for a single item, `urls` with one entry per item (always set).
   */
  preview: Omit<ToolPreview, "consequence"> & {
    url: string;
    urls: string[];
    /** Read `url` with the user's session; show `text` with `{count}` when the count is above 0. */
    consequence?: NonNullable<ToolPreview["consequence"]> & { url: string };
  };
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  /** Where the user decided: the approval page or an ntfy button. */
  decidedVia: "browser" | "phone" | null;
}

const LIVE: ApprovalStatus[] = ["PENDING", "APPROVED"];
/** States an approval never leaves. */
const FINAL: ApprovalStatus[] = ["DENIED", "EXPIRED", "USED", "CANCELLED"];
/** A finished approval (with the arguments the AI sent) is deleted this long after it ended. */
export const APPROVAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Sensitive tool calls wait for the user's approval on the Connected AI page.
 * An approval is bound to the user, the AI client, the tool and the exact
 * arguments; it is used at most once (atomic APPROVED -> USED) and the call
 * then runs from the stored arguments. Only the user's browser session can
 * decide one; the agent can only create it.
 */
@Injectable()
export class ApprovalService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ApprovalService.name);
  private timer: NodeJS.Timeout | undefined;
  /** Wake-ups of the calls waiting in waitForDecision, by approval id. */
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Replaceable in tests. */
  now: () => Date = () => new Date();
  /** Resolves after `ms`, or as soon as `signal` aborts. Replaceable in tests. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly realtime: RealtimePublisher,
    private readonly registry: ToolRegistry,
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.housekeep(), 60_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** The page where the user decides. */
  pageUrl(id: string): string {
    return new URL(`/ai/approvals/${id}`, this.config.apiBaseUrl).href;
  }

  /** The newest approval of this exact call that is still waiting or usable. */
  async findLive(
    userId: string,
    clientId: string,
    tool: ApiTool,
    args: Record<string, unknown>,
  ): Promise<Approval | null> {
    return this.prisma.approval.findFirst({
      where: {
        userId,
        clientId,
        tool: tool.name,
        argsHash: argsHash(args),
        status: { in: LIVE },
        expiresAt: { gt: this.now() },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * The newest approval of this exact call, whatever its state, if it is
   * recent: what the client's retry after the approval page is answered from.
   */
  async findLatest(
    userId: string,
    clientId: string,
    tool: ApiTool,
    args: Record<string, unknown>,
  ): Promise<Approval | null> {
    return this.prisma.approval.findFirst({
      where: {
        userId,
        clientId,
        tool: tool.name,
        argsHash: argsHash(args),
        createdAt: { gt: new Date(this.now().getTime() - 2 * APPROVAL_TTL_MS) },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Creates a PENDING approval, tells the user (notification in the same
   * transaction, server-written text only: client host, tool name and the
   * items' real titles) and their open web app tabs.
   */
  async create(
    userId: string,
    clientId: string,
    tool: ApiTool,
    args: Record<string, unknown>,
    itemTitles: string[],
    consequence?: string,
  ): Promise<Approval> {
    if (!tool.preview) throw new Error(`${tool.name} has no preview`);
    const paths = previewPaths(tool.preview, args);
    return this.insert(
      userId,
      clientId,
      {
        tool: tool.name,
        argsHash: argsHash(args),
        args,
        previewPath: paths[0] ?? "",
        ...(paths.length > 1 || tool.preview?.list
          ? { previewPaths: paths }
          : {}),
      },
      `wants to run ${tool.name}${describeItems(itemTitles, paths.length)}${consequence ? ` (${consequence})` : ""}`,
      // A batch is only approved on the page, where every item is shown.
      paths.length > 1,
    );
  }

  /** The bulk-write guard's approval: no item to show, the page lists the recent tools. */
  async createBulk(
    userId: string,
    clientId: string,
    recentTools: string[],
  ): Promise<Approval> {
    return this.insert(
      userId,
      clientId,
      {
        tool: BULK_WRITE_TOOL,
        argsHash: argsHash({}),
        args: {
          recentTools,
          limit: BULK_WRITE_LIMIT,
          windowSeconds: BULK_WRITE_WINDOW_MS / 1000,
        },
        previewPath: "",
      },
      `has changed ${recentTools.length} items within ${BULK_WRITE_WINDOW_MS / 60_000} minutes and asks to keep going (${summarize(recentTools)})`,
      true,
    );
  }

  /** The newest bulk-write approval of this user and client that is still waiting or usable. */
  async findLiveBulk(
    userId: string,
    clientId: string,
  ): Promise<Approval | null> {
    return this.prisma.approval.findFirst({
      where: {
        userId,
        clientId,
        tool: BULK_WRITE_TOOL,
        status: { in: LIVE },
        expiresAt: { gt: this.now() },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /** The newest bulk-write approval whatever its state, if recent (a retry after the page). */
  async findLatestBulk(
    userId: string,
    clientId: string,
  ): Promise<Approval | null> {
    return this.prisma.approval.findFirst({
      where: {
        userId,
        clientId,
        tool: BULK_WRITE_TOOL,
        createdAt: { gt: new Date(this.now().getTime() - 2 * APPROVAL_TTL_MS) },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /** When the user last let this client carry on (its newest used bulk-write approval), if within the window. */
  async lastBulkUnlock(userId: string, clientId: string): Promise<Date | null> {
    const row = await this.prisma.approval.findFirst({
      where: {
        userId,
        clientId,
        tool: BULK_WRITE_TOOL,
        status: "USED",
        usedAt: {
          gt: new Date(this.now().getTime() - BULK_WRITE_WINDOW_MS),
        },
      },
      orderBy: { usedAt: "desc" },
      select: { usedAt: true },
    });
    return row?.usedAt ?? null;
  }

  /**
   * Creates a PENDING approval, tells the user (notification in the same
   * transaction, server-written text only: client host, tool name and the
   * items' real titles) and their open web app tabs.
   */
  private async insert(
    userId: string,
    clientId: string,
    row: {
      tool: string;
      argsHash: string;
      args: Record<string, unknown>;
      previewPath: string;
      previewPaths?: string[];
    },
    what: string,
    batch: boolean,
  ): Promise<Approval> {
    const now = this.now();
    const waiting = await this.prisma.approval.count({
      where: { userId, status: "PENDING", expiresAt: { gt: now } },
    });
    if (waiting >= MAX_PENDING) throw new TooManyPendingError();

    // Only the hashes are stored; the tokens go out once, in the ntfy push.
    // A batch gets none: it can't be approved from a notification.
    const approve = batch ? undefined : newActionToken();
    const deny = batch ? undefined : newActionToken();
    const approval = await this.prisma.$transaction(async (tx) => {
      const created = await tx.approval.create({
        data: {
          userId,
          clientId,
          tool: row.tool,
          argsHash: row.argsHash,
          args: row.args as Prisma.InputJsonValue,
          previewPath: row.previewPath,
          ...(row.previewPaths ? { previewPaths: row.previewPaths } : {}),
          status: "PENDING",
          createdAt: now,
          expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
          approveTokenHash: approve?.hash ?? null,
          denyTokenHash: deny?.hash ?? null,
        },
      });
      await this.notify(
        created,
        what,
        approve && deny ? { approve: approve.token, deny: deny.token } : null,
        tx,
      );
      return created;
    });
    void this.realtime.approvalChanged(userId, "approval.created", {
      approvalId: approval.id,
      status: approval.status,
    });
    return approval;
  }

  /**
   * Waits until the user decides or `timeoutMs` passes; a closed client
   * request aborts the wait. Returns the approval as it is then. A decision
   * made in this process wakes the wait at once; otherwise the row is read
   * again every DECISION_POLL_MS. Waking only triggers a re-read: the
   * database row stays the only source of the answer.
   */
  async waitForDecision(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Approval | null> {
    const deadline = this.now().getTime() + timeoutMs;
    // Registered before the first read, so a decision between a read and the
    // following sleep still cuts that sleep short.
    let round = new AbortController();
    const wake = () => round.abort();
    let waiting = this.waiters.get(id);
    if (!waiting) this.waiters.set(id, (waiting = new Set()));
    waiting.add(wake);
    signal?.addEventListener("abort", wake);
    try {
      for (;;) {
        const current = round;
        const row = await this.prisma.approval.findUnique({ where: { id } });
        if (!row || row.status !== "PENDING") return row;
        const left = deadline - this.now().getTime();
        if (signal?.aborted || left <= 0) return row;
        await this.sleep(Math.min(DECISION_POLL_MS, left), current.signal);
        if (current.signal.aborted) round = new AbortController();
      }
    } finally {
      waiting.delete(wake);
      if (waiting.size === 0 && this.waiters.get(id) === waiting) {
        this.waiters.delete(id);
      }
      signal?.removeEventListener("abort", wake);
    }
  }

  /** Wakes the calls waiting for `id`, or for every approval without one. */
  private wake(id?: string): void {
    const sets =
      id === undefined ? [...this.waiters.values()] : [this.waiters.get(id)];
    for (const set of sets) for (const wake of set ?? []) wake();
  }

  /**
   * Single use: only one caller can turn APPROVED into USED. Returns the
   * stored arguments to run with, or `undefined` if it was used, expired or
   * cancelled in the meantime. `requestHash` is the fingerprint of the request
   * those arguments make; mcp-gate lets exactly that request through, once.
   */
  async claim(
    id: string,
    requestHash: string | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    const now = this.now();
    const { count } = await this.prisma.approval.updateMany({
      where: { id, status: "APPROVED", expiresAt: { gt: now } },
      data: { status: "USED", usedAt: now, requestHash: requestHash ?? null },
    });
    if (count !== 1) return undefined;
    const row = await this.prisma.approval.findUnique({ where: { id } });
    if (!row) return undefined;
    void this.realtime.approvalChanged(row.userId, "approval.used", {
      approvalId: id,
      status: "USED",
    });
    return row.args as Record<string, unknown>;
  }

  /** The user's decision from the page. Someone else's approval is a 404. */
  async decide(
    userId: string,
    id: string,
    status: "APPROVED" | "DENIED",
  ): Promise<ApprovalView> {
    const now = this.now();
    const existing = await this.prisma.approval.findFirst({
      where: { id, userId },
    });
    if (!existing) throw new NotFoundException("Approval not found");
    const { count } = await this.prisma.approval.updateMany({
      where: { id, userId, status: "PENDING", expiresAt: { gt: now } },
      data: decision(status, now, "browser"),
    });
    if (count !== 1) {
      throw new ConflictException(
        "This request was already decided, has expired or was cancelled",
      );
    }
    this.wake(id);
    void this.realtime.approvalChanged(userId, "approval.decided", {
      approvalId: id,
      status,
    });
    return this.get(userId, id);
  }

  /**
   * A decision from the ntfy Approve / Deny button: no session, only the
   * one-time token for exactly this approval and this decision. Every failure
   * (unknown id, wrong token, already decided, expired) is the same 404, so
   * the endpoint tells a guesser nothing.
   */
  async decideByToken(
    id: string,
    status: "APPROVED" | "DENIED",
    token: string | undefined,
  ): Promise<void> {
    const refused = new NotFoundException(
      "This approval link is not valid (anymore)",
    );
    if (!token || token.length > 128) throw refused;
    const now = this.now();
    const row = await this.prisma.approval.findUnique({ where: { id } });
    const stored =
      status === "APPROVED" ? row?.approveTokenHash : row?.denyTokenHash;
    if (!row || !stored || !sameHash(stored, tokenHash(token))) throw refused;
    const { count } = await this.prisma.approval.updateMany({
      where: {
        id,
        status: "PENDING",
        expiresAt: { gt: now },
        ...(status === "APPROVED"
          ? { approveTokenHash: stored }
          : { denyTokenHash: stored }),
      },
      data: decision(status, now, "phone"),
    });
    if (count !== 1) throw refused;
    this.wake(id);
    void this.realtime.approvalChanged(row.userId, "approval.decided", {
      approvalId: id,
      status,
    });
  }

  async list(userId: string): Promise<{ items: ApprovalView[] }> {
    const rows = await this.prisma.approval.findMany({
      where: { userId, status: "PENDING", expiresAt: { gt: this.now() } },
      orderBy: { createdAt: "desc" },
    });
    return { items: rows.map((row) => this.toView(row)) };
  }

  async get(userId: string, id: string): Promise<ApprovalView> {
    const row = await this.prisma.approval.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException("Approval not found");
    return this.toView(row);
  }

  /** A disconnected client's waiting and approved calls never run. */
  async cancelFor(userId: string, clientId?: string): Promise<void> {
    const { count } = await this.prisma.approval.updateMany({
      where: {
        userId,
        ...(clientId !== undefined ? { clientId } : {}),
        status: { in: LIVE },
      },
      data: { status: "CANCELLED", decidedAt: this.now() },
    });
    if (count > 0) {
      this.wake();
      void this.realtime.approvalChanged(userId, "approval.decided", {
        approvalId: "*",
        status: "CANCELLED",
      });
    }
  }

  /** Runs every minute. */
  async housekeep(): Promise<void> {
    await this.expireOld();
    await this.deleteFinished();
  }

  /** Idempotent; runs every minute. */
  async expireOld(): Promise<number> {
    try {
      const { count } = await this.prisma.approval.updateMany({
        where: { status: { in: LIVE }, expiresAt: { lte: this.now() } },
        data: { status: "EXPIRED" },
      });
      return count;
    } catch (err) {
      this.logger.warn(`approval expiry failed: ${(err as Error).message}`);
      return 0;
    }
  }

  /**
   * Deletes approvals that ended more than `APPROVAL_RETENTION_MS` ago.
   * `expiresAt` bounds the end from above (deciding resets it to the retry
   * window, using or cancelling happens before it), so this keeps every
   * approval at least that long and uses the `(status, expires_at)` index.
   * Idempotent; runs every minute.
   */
  async deleteFinished(): Promise<number> {
    try {
      const { count } = await this.prisma.approval.deleteMany({
        where: {
          status: { in: FINAL },
          expiresAt: {
            lt: new Date(this.now().getTime() - APPROVAL_RETENTION_MS),
          },
        },
      });
      if (count > 0) this.logger.log(`Deleted ${count} finished approval(s)`);
      return count;
    } catch (err) {
      this.logger.warn(`approval cleanup failed: ${(err as Error).message}`);
      return 0;
    }
  }

  async removeUser(userId: string): Promise<void> {
    await this.prisma.approval.deleteMany({ where: { userId } });
  }

  /**
   * Two commands in the transaction. The user's own browser and phone get the
   * item titles (a single item can be approved or denied from the phone; a
   * batch only opens the page, where every item is shown). E-mail and Discord
   * get a generic text and the link, no titles and no arguments: they leave
   * the user's own devices.
   */
  private async notify(
    approval: Approval,
    what: string,
    tokens: { approve: string; deny: string } | null,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const url = this.pageUrl(approval.id);
    const host = new URL(url).host;
    const common = {
      recipientType: "user",
      recipientUserId: approval.userId,
      contextKey: "mcp-approval",
      data: { approvalId: approval.id, url },
    };
    await this.outbox.enqueueCommand(
      SEND_NOTIFICATION_COMMAND,
      {
        ...common,
        channels: ["browser", "ntfy"],
        message: {
          title: "An AI agent asks for your OK",
          body: `${hostOf(approval.clientId)} ${what}. Approve or deny it within 5 minutes at ${url}. Only approve on ${host}.`,
        },
        channelOverrides: {
          browser: { url: new URL(url).pathname },
          ntfy: {
            click: url,
            tags: ["robot"],
            actions: tokens
              ? [
                  // Approve / Deny right from the phone; nexus-notifications
                  // publishes these to ntfy but never stores them.
                  this.phoneAction(
                    "Approve",
                    approval.id,
                    "approve",
                    tokens.approve,
                  ),
                  this.phoneAction("Deny", approval.id, "deny", tokens.deny),
                  { action: "view", label: "Show details", url },
                ]
              : [{ action: "view", label: "Review", url }],
          },
        },
      },
      { tx },
    );
    await this.outbox.enqueueCommand(
      SEND_NOTIFICATION_COMMAND,
      {
        ...common,
        channels: ["email", "discord"],
        message: {
          title: "An AI action is waiting for your approval",
          body: `An AI action is waiting for your approval. Review it within 5 minutes at ${url}. Only approve on ${host}.`,
        },
      },
      { tx },
    );
  }

  /** The public endpoint an ntfy button POSTs to, with its one-time token. */
  actionUrl(id: string, decision: "approve" | "deny"): string {
    return new URL(
      `/api/mcp/approval-actions/${id}/${decision}`,
      this.config.apiBaseUrl,
    ).href;
  }

  private phoneAction(
    label: string,
    id: string,
    decision: "approve" | "deny",
    token: string,
  ) {
    return {
      action: "http",
      label,
      url: this.actionUrl(id, decision),
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      clear: true,
    };
  }

  private toView(row: Approval): ApprovalView {
    const tool = this.registry
      .operations()
      .find((operation) => operation.name === row.tool);
    return {
      id: row.id,
      tool: row.tool,
      clientId: row.clientId,
      clientHost: hostOf(row.clientId),
      args: row.args as Record<string, unknown>,
      preview: {
        path: tool?.preview?.path ?? "",
        title: tool?.preview?.title ?? "title",
        details: tool?.preview?.details ?? [],
        ...(tool?.preview?.list ? { list: tool.preview.list } : {}),
        ...(tool?.preview?.consequence
          ? {
              consequence: {
                ...tool.preview.consequence,
                url: fillPreview(
                  tool.preview.consequence.path,
                  row.args as Record<string, unknown>,
                ),
              },
            }
          : {}),
        url: row.previewPath,
        urls: Array.isArray(row.previewPaths)
          ? (row.previewPaths as string[])
          : [row.previewPath],
      },
      status: row.status as ApprovalStatus,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedVia: row.decidedVia as "browser" | "phone" | null,
    };
  }
}

/** The update for a decision: one-time phone tokens die with it. */
function decision(
  status: "APPROVED" | "DENIED",
  now: Date,
  via: "browser" | "phone",
): Prisma.ApprovalUpdateManyMutationInput {
  return {
    status,
    decidedAt: now,
    decidedVia: via,
    approveTokenHash: null,
    denyTokenHash: null,
    // Approved: from now on the agent has the full time to retry.
    ...(status === "APPROVED"
      ? { expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS) }
      : {}),
  };
}

/** A one-time action token (256 bit) and the hash that is stored instead of it. */
export function newActionToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: tokenHash(token) };
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The read route of every item a call affects: one, or one per element of a list preview. */
export function previewPaths(
  preview: ToolPreview,
  args: Record<string, unknown>,
): string[] {
  if (!preview.list) return [fillPreview(preview.path, args)];
  const ids = args[preview.list];
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error(`${preview.list} is not a list of ids`);
  }
  return ids.map((id: unknown) =>
    fillPreview(preview.path, { ...args, [preview.list as string]: id }),
  );
}

/** The distinct tool names with counts, e.g. `todos_complete x8, todos_update x2`. */
export function summarize(tools: string[]): string {
  const counts = new Map<string, number>();
  for (const name of tools) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, n]) => `${name} x${n}`).join(", ");
}

/** ` on "A"`, or ` on 5 items: "A", "B", "C" and 2 more` (titles shortened). */
export function describeItems(titles: string[], count: number): string {
  const quoted = titles.slice(0, 3).map((t) => `"${t.slice(0, 60)}"`);
  if (count <= 1) {
    return titles[0] ? ` on "${titles[0].slice(0, 120)}"` : "";
  }
  const more = count - quoted.length;
  if (quoted.length === 0) return ` on ${count} items`;
  return ` on ${count} items: ${quoted.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** `/api/todos/{id}` + `{ id }` -> `/api/todos/<id>`, each value one safe segment. */
export function fillPreview(
  template: string,
  args: Record<string, unknown>,
): string {
  return template.replace(/\{([^}]+)\}/g, (_m, name: string) =>
    assertSafeSegment(name, args[name]),
  );
}
