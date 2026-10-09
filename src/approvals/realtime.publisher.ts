import { Inject, Injectable, Logger } from "@nestjs/common";
import { DelegationTokenService } from "@janikgeist/nexus-authz";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";

/** nexus-realtime lets a user read only `mcp-approvals:<their own sub>`. */
export const APPROVALS_TOPIC_TYPE = "mcp-approvals";

/**
 * Tells the user's open web app tabs that an approval appeared or changed
 * (the live banner), through nexus-realtime's internal publish endpoint.
 * Ids only: the page re-reads the approval with the user's session. Best
 * effort: a missed event is caught by the page's own refresh.
 */
@Injectable()
export class RealtimePublisher {
  private readonly logger = new Logger(RealtimePublisher.name);
  /** Replaceable in tests. */
  fetchFn: typeof fetch = (input, init) => fetch(input, init);

  constructor(
    private readonly tokens: DelegationTokenService,
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
  ) {}

  async approvalChanged(
    userId: string,
    type: "approval.created" | "approval.decided" | "approval.used",
    data: { approvalId: string; status: string },
  ): Promise<void> {
    try {
      const response = await this.fetchFn(
        new URL("/internal/publish", this.config.realtimeUrl),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.tokens.sign("nexus-realtime")}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: `${APPROVALS_TOPIC_TYPE}:${userId}`,
            type,
            data,
          }),
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (err) {
      this.logger.warn(
        `could not publish ${type} for ${userId}: ${(err as Error).message}`,
      );
    }
  }
}
