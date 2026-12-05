import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { Connection, Prisma, ScopeOverride } from "@prisma/client";
import { OutboxService } from "@nexusofconstructs/messaging";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PrismaService } from "../prisma/prisma.service";
import { TokenExchanger } from "../auth/token-exchange";
import { ToolRegistry } from "../tools/tool-registry";
import { ApprovalService } from "../approvals/approval.service";
import { hostOf } from "./client-host";
import { knownScopes, scopeLabel } from "./scopes";

export const CONNECTION_STATUSES = ["PENDING", "ACTIVE", "BLOCKED"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

import { SEND_NOTIFICATION_COMMAND } from "./notification-command";

export { SEND_NOTIFICATION_COMMAND };

/** A connection as the Connected AI page shows it. */
export interface ConnectionView {
  id: string;
  /** The client's metadata document URL (CIMD client id). */
  clientId: string;
  /** Host of the client id, e.g. `claude.ai`: what the user recognises. */
  clientHost: string;
  status: ConnectionStatus;
  connectedAt: string;
  lastUsedAt: string;
  activatedAt: string | null;
  blockedAt: string | null;
  permissions: PermissionView[];
}

/** One permission switch on a connection card. */
export interface PermissionView {
  scope: string;
  /** The consent text, e.g. "Create and change your todos". */
  label: string;
  /** The user allowed it in Keycloak (it was in the client's last token). */
  granted: boolean;
  /** Not switched off here. A granted but switched-off scope is refused. */
  enabled: boolean;
}

type ConnectionRow = Connection & { scopeOverrides: ScopeOverride[] };
const withOverrides = { scopeOverrides: true } as const;

/** `last_seen` is written at most this often per connection while its scopes stay the same. */
export const TOUCH_INTERVAL_MS = 60_000;
/** Bound of the in-memory touch cache; expired entries are dropped beyond it. */
const MAX_TOUCHED = 10_000;

/** Which AI clients a user has connected, their state and when they were last used. */
@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);
  /** user + client -> when `last_seen` was last written, and with which scopes. */
  private readonly touched = new Map<string, { at: number; scopes: string }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly exchanger: TokenExchanger,
    private readonly registry: ToolRegistry,
    private readonly approvals: ApprovalService,
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
  ) {}

  /**
   * Records an authenticated call by `clientId` for `userId`. A client seen for
   * the first time becomes a PENDING connection, and the user is told about it
   * in the same transaction (outbox). Never fails the request: bookkeeping
   * errors are logged and swallowed, and the access check still refuses tools
   * for a connection that couldn't be recorded.
   *
   * A known connection is written at most once a minute (TOUCH_INTERVAL_MS)
   * per process, unless its scopes changed: `tools/list` and pings don't each
   * cost a database write. Only bookkeeping is skipped; the access check reads
   * the connection's state on every tool call.
   */
  async touch(
    userId: string,
    clientId: string,
    scopes: readonly string[] = [],
    now = new Date(),
  ): Promise<void> {
    const lastScopes = scopes.join(" ").slice(0, 1000);
    const key = `${userId}\n${clientId}`;
    const last = this.touched.get(key);
    if (
      last &&
      last.scopes === lastScopes &&
      now.getTime() - last.at < TOUCH_INTERVAL_MS
    ) {
      return;
    }
    try {
      const { count } = await this.prisma.connection.updateMany({
        where: { userId, clientId },
        data: { lastSeen: now, lastScopes },
      });
      if (count > 0) {
        this.remember(key, now.getTime(), lastScopes);
        return;
      }
      await this.prisma.$transaction(async (tx) => {
        const connection = await tx.connection.create({
          data: {
            userId,
            clientId,
            status: "PENDING",
            lastScopes,
            firstSeen: now,
            lastSeen: now,
          },
        });
        await this.notifyNewConnection(connection, tx);
      });
      this.remember(key, now.getTime(), lastScopes);
    } catch (err) {
      // P2002: a parallel first call created it a moment ago.
      if ((err as { code?: string }).code === "P2002") return;
      this.logger.warn(
        `could not record the connection of ${clientId} for ${userId}: ${(err as Error).message}`,
      );
    }
  }

  private remember(key: string, at: number, scopes: string): void {
    this.touched.delete(key);
    this.touched.set(key, { at, scopes });
    if (this.touched.size <= MAX_TOUCHED) return;
    for (const [k, v] of this.touched) {
      if (at - v.at >= TOUCH_INTERVAL_MS) this.touched.delete(k);
    }
    // Still full of fresh entries: drop the oldest (insertion order).
    while (this.touched.size > MAX_TOUCHED) {
      const oldest = this.touched.keys().next().value as string;
      this.touched.delete(oldest);
    }
  }

  /** The next call of these connections writes again (e.g. after they were deleted). */
  private forget(userId: string): void {
    for (const key of this.touched.keys()) {
      if (key.startsWith(`${userId}\n`)) this.touched.delete(key);
    }
  }

  async list(userId: string): Promise<{ items: ConnectionView[] }> {
    const rows = await this.prisma.connection.findMany({
      where: { userId },
      orderBy: { firstSeen: "desc" },
      include: withOverrides,
    });
    return { items: rows.map((row) => this.toView(row)) };
  }

  /**
   * Confirm or "Allow again" (ACTIVE) or disconnect (BLOCKED) one of the
   * user's connections. Someone else's id is a 404.
   */
  async setStatus(
    userId: string,
    id: string,
    status: "ACTIVE" | "BLOCKED",
    now = new Date(),
  ): Promise<ConnectionView> {
    const existing = await this.prisma.connection.findFirst({
      where: { id, userId },
    });
    if (!existing) throw new NotFoundException("Connection not found");
    const updated = await this.prisma.connection.update({
      where: { id: existing.id },
      data:
        status === "ACTIVE"
          ? { status, activatedAt: now, blockedAt: null }
          : { status, blockedAt: now },
      include: withOverrides,
    });
    if (status === "BLOCKED") {
      this.exchanger.evict(userId, existing.clientId);
      // A disconnected agent's waiting or approved actions never run.
      await this.approvals.cancelFor(userId, existing.clientId);
    }
    return this.toView(updated);
  }

  /**
   * Switches one permission of one of the user's connections on or off
   * (idempotent). Cached API tokens of the client are dropped either way, so
   * the next call is decided afresh. Unknown permission or someone else's
   * connection: 404.
   */
  async setPermission(
    userId: string,
    id: string,
    scope: string,
    enabled: boolean,
  ): Promise<ConnectionView> {
    if (!knownScopes(this.registry.operations()).includes(scope)) {
      throw new NotFoundException("Unknown permission");
    }
    const existing = await this.prisma.connection.findFirst({
      where: { id, userId },
    });
    if (!existing) throw new NotFoundException("Connection not found");
    if (enabled) {
      await this.prisma.scopeOverride.deleteMany({
        where: { connectionId: existing.id, scope },
      });
    } else {
      await this.prisma.scopeOverride.upsert({
        where: { connectionId_scope: { connectionId: existing.id, scope } },
        create: { connectionId: existing.id, scope },
        update: {},
      });
    }
    this.exchanger.evict(userId, existing.clientId);
    const row = await this.prisma.connection.findUniqueOrThrow({
      where: { id: existing.id },
      include: withOverrides,
    });
    return this.toView(row);
  }

  /** "Disconnect all": every connection blocked, and a user-level marker for any it missed. */
  async blockAll(
    userId: string,
    now = new Date(),
  ): Promise<{ blocked: number }> {
    const [{ count }] = await this.prisma.$transaction([
      this.prisma.connection.updateMany({
        where: { userId, status: { not: "BLOCKED" } },
        data: { status: "BLOCKED", blockedAt: now },
      }),
      this.prisma.userState.upsert({
        where: { userId },
        create: { userId, blockedSince: now },
        update: { blockedSince: now },
      }),
    ]);
    this.exchanger.evict(userId);
    await this.approvals.cancelFor(userId);
    return { blocked: count };
  }

  /** Forgets every connection and setting of a deleted user. */
  /** Runs in the cleanup message's transaction. */
  async removeUser(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<number> {
    const { count } = await tx.connection.deleteMany({ where: { userId } });
    this.forget(userId);
    await tx.userState.deleteMany({ where: { userId } });
    await tx.riskAcknowledgment.deleteMany({ where: { userId } });
    await tx.activityLog.deleteMany({ where: { userId } });
    await tx.approval.deleteMany({ where: { userId } });
    return count;
  }

  private toView(row: ConnectionRow): ConnectionView {
    const granted = new Set((row.lastScopes ?? "").split(" "));
    const off = new Set(row.scopeOverrides.map((o) => o.scope));
    return {
      ...baseView(row),
      permissions: knownScopes(this.registry.operations()).map((scope) => ({
        scope,
        label: scopeLabel(scope),
        granted: granted.has(scope),
        enabled: !off.has(scope),
      })),
    };
  }

  /**
   * Server-written text only: the client's host is the one detail taken from
   * the token, and Keycloak's CIMD policy limits it to trusted domains.
   */
  private async notifyNewConnection(
    connection: Connection,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const page = new URL("/ai", this.config.apiBaseUrl).href;
    await this.outbox.enqueueCommand(
      SEND_NOTIFICATION_COMMAND,
      {
        recipientType: "user",
        recipientUserId: connection.userId,
        channels: ["browser", "ntfy", "email", "discord"],
        message: {
          title: "New AI connection",
          body: `${hostOf(connection.clientId)} connected to your Nexus account. It can't do anything until you confirm it at ${page}. If this wasn't you, disconnect it there.`,
        },
        contextKey: "mcp-connection",
        data: { connectionId: connection.id, url: page },
      },
      { tx },
    );
  }
}

function baseView(row: Connection): Omit<ConnectionView, "permissions"> {
  return {
    id: row.id,
    clientId: row.clientId,
    clientHost: hostOf(row.clientId),
    status: row.status as ConnectionStatus,
    connectedAt: row.firstSeen.toISOString(),
    lastUsedAt: row.lastSeen.toISOString(),
    activatedAt: row.activatedAt?.toISOString() ?? null,
    blockedAt: row.blockedAt?.toISOString() ?? null,
  };
}
