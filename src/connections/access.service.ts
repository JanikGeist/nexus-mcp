import { Inject, Injectable } from "@nestjs/common";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PrismaService } from "../prisma/prisma.service";
import { AcknowledgmentService } from "./acknowledgment.service";

/**
 * Decides, before every tool call, whether this user's connection of this AI
 * client may act at all: the current risk notice is accepted, the user hasn't
 * pressed "Disconnect all" since the connection was last allowed, and the
 * connection itself is confirmed and not disconnected. Checked against the
 * database on each call, so a disconnect stops the very next call whatever
 * token the client holds.
 */
@Injectable()
export class AccessService {
  private readonly page: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly acknowledgments: AcknowledgmentService,
    @Inject(MCP_CONFIG) config: McpConfig,
  ) {
    this.page = new URL("/ai", config.apiBaseUrl).href;
  }

  /** Why the call is refused, as the message the model gets; `undefined` when it may go ahead. */
  async denial(userId: string, clientId: string): Promise<string | undefined> {
    if (!(await this.acknowledgments.hasAccepted(userId))) {
      return `The user has to accept the AI connector terms at ${this.page} first. Ask them to do that, then try again.`;
    }
    const [connection, state] = await Promise.all([
      this.prisma.connection.findUnique({
        where: { userId_clientId: { userId, clientId } },
      }),
      this.prisma.userState.findUnique({ where: { userId } }),
    ]);
    const blockedByUser =
      state?.blockedSince != null &&
      (connection?.activatedAt == null ||
        connection.activatedAt <= state.blockedSince);
    if (
      connection?.status === "BLOCKED" ||
      (blockedByUser && connection?.status === "ACTIVE")
    ) {
      return `This AI connection was disconnected by the user. Only they can allow it again, at ${this.page}.`;
    }
    if (connection?.status !== "ACTIVE") {
      return `This is a new AI connection: the user has to confirm it at ${this.page} first. Ask them to do that, then try again.`;
    }
    return undefined;
  }
}
