import { Inject, Injectable } from "@nestjs/common";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { PrismaService } from "../prisma/prisma.service";
import { AcknowledgmentService } from "./acknowledgment.service";
import type { ActivityOutcome } from "./activity.service";
import { scopeLabel } from "./scopes";

export interface Denial {
  outcome: ActivityOutcome;
  /** What the model gets as the tool result. */
  message: string;
}

/**
 * Decides, before every tool call, whether this user's connection of this AI
 * client may use the tool at all: the current risk notice is accepted, the
 * user hasn't pressed "Disconnect all" since the connection was last allowed,
 * the connection is confirmed and not disconnected, and the user hasn't
 * switched off the permission the tool needs. Checked against the database on
 * each call, so a change on the Connected AI page stops the very next call
 * whatever token the client holds.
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

  /** Why the call is refused; `undefined` when it may go ahead. */
  async denial(
    userId: string,
    clientId: string,
    scope: string,
  ): Promise<Denial | undefined> {
    if (!(await this.acknowledgments.hasAccepted(userId))) {
      return {
        outcome: "TERMS",
        message: `The user has to accept the AI connector terms at ${this.page} first. Ask them to do that, then try again.`,
      };
    }
    const [connection, state] = await Promise.all([
      this.prisma.connection.findUnique({
        where: { userId_clientId: { userId, clientId } },
        include: { scopeOverrides: { where: { scope } } },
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
      return {
        outcome: "BLOCKED",
        message: `This AI connection was disconnected by the user. Only they can allow it again, at ${this.page}.`,
      };
    }
    if (!connection || connection.status !== "ACTIVE") {
      return {
        outcome: "PENDING",
        message: `This is a new AI connection: the user has to confirm it at ${this.page} first. Ask them to do that, then try again.`,
      };
    }
    if (connection.scopeOverrides.length > 0) {
      return {
        outcome: "SWITCHED_OFF",
        message: `The user switched off the permission "${scopeLabel(scope)}" for this AI connection. Only they can switch it back on, at ${this.page}; asking for it again won't help.`,
      };
    }
    return undefined;
  }

  /**
   * Whether the user switched `scope` off for this connection. The step-up
   * challenge asks for nothing then: Keycloak would grant the scope again from
   * the stored consent, and the switch has to win.
   */
  async isSwitchedOff(
    userId: string,
    clientId: string,
    scope: string,
  ): Promise<boolean> {
    const count = await this.prisma.scopeOverride.count({
      where: { scope, connection: { userId, clientId } },
    });
    return count > 0;
  }
}
