import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { Connection, Prisma } from "@prisma/client";
import { OutboxService } from "@janikgeist/nexus-messaging";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PrismaService } from "../prisma/prisma.service";
import { TokenExchanger } from "../auth/token-exchange";

export const CONNECTION_STATUSES = ["PENDING", "ACTIVE", "BLOCKED"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** nexus-notifications consumes this command from `nexus.commands`. */
export const SEND_NOTIFICATION_COMMAND = "notifications.send";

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
}

/** Which AI clients a user has connected, their state and when they were last used. */
@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly exchanger: TokenExchanger,
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
  ) {}

  /**
   * Records an authenticated call by `clientId` for `userId`. A client seen for
   * the first time becomes a PENDING connection, and the user is told about it
   * in the same transaction (outbox). Never fails the request: bookkeeping
   * errors are logged and swallowed, and the access check still refuses tools
   * for a connection that couldn't be recorded.
   */
  async touch(
    userId: string,
    clientId: string,
    now = new Date(),
  ): Promise<void> {
    try {
      const { count } = await this.prisma.connection.updateMany({
        where: { userId, clientId },
        data: { lastSeen: now },
      });
      if (count > 0) return;
      await this.prisma.$transaction(async (tx) => {
        const connection = await tx.connection.create({
          data: {
            userId,
            clientId,
            status: "PENDING",
            firstSeen: now,
            lastSeen: now,
          },
        });
        await this.notifyNewConnection(connection, tx);
      });
    } catch (err) {
      // P2002: a parallel first call created it a moment ago.
      if ((err as { code?: string }).code === "P2002") return;
      this.logger.warn(
        `could not record the connection of ${clientId} for ${userId}: ${(err as Error).message}`,
      );
    }
  }

  async list(userId: string): Promise<{ items: ConnectionView[] }> {
    const rows = await this.prisma.connection.findMany({
      where: { userId },
      orderBy: { firstSeen: "desc" },
    });
    return { items: rows.map(toView) };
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
    });
    if (status === "BLOCKED") this.exchanger.evict(userId, existing.clientId);
    return toView(updated);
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
    return { blocked: count };
  }

  /** Forgets every connection and setting of a deleted user. */
  async removeUser(userId: string): Promise<number> {
    const [{ count }] = await this.prisma.$transaction([
      this.prisma.connection.deleteMany({ where: { userId } }),
      this.prisma.userState.deleteMany({ where: { userId } }),
      this.prisma.riskAcknowledgment.deleteMany({ where: { userId } }),
    ]);
    return count;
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

export function hostOf(clientId: string): string {
  try {
    return new URL(clientId).host || clientId;
  } catch {
    return clientId;
  }
}

function toView(row: Connection): ConnectionView {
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
