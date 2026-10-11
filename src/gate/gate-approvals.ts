import { Inject, Injectable, OnModuleDestroy } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { MCP_CONFIG } from "../config/config.module";
import type { GateConfig } from "./gate-config";

/** How long after nexus-mcp claimed an approval its request may pass the gate. */
export const APPROVAL_PASS_WINDOW_MS = 60_000;

/**
 * The gate's view of the approvals (TKT-130): with its own MySQL user, which may
 * read the approvals table and set only `gate_consumed_at`, it lets a sensitive
 * request through once if nexus-mcp claimed an approval for exactly that request
 * (same user, same fingerprint) within the last minute. A call nexus-mcp made
 * without an approval, or a token used directly, finds no such row.
 */
@Injectable()
export class GateApprovals implements OnModuleDestroy {
  private readonly prisma: PrismaClient;
  /** Replaceable in tests. */
  now: () => number = () => Date.now();

  constructor(@Inject(MCP_CONFIG) config: GateConfig) {
    this.prisma = new PrismaClient({ datasourceUrl: config.databaseUrl });
  }

  /** Marks one matching approval as passed; false when there is none (left). */
  async consume(userId: string, requestHash: string): Promise<boolean> {
    const since = new Date(this.now() - APPROVAL_PASS_WINDOW_MS);
    // One statement, so two requests racing for the same approval can't both pass.
    const updated = await this.prisma.$executeRaw`
      UPDATE approvals SET gate_consumed_at = ${new Date(this.now())}
      WHERE user_id = ${userId} AND request_hash = ${requestHash}
        AND status = 'USED' AND used_at >= ${since}
        AND gate_consumed_at IS NULL
      ORDER BY used_at LIMIT 1`;
    return updated === 1;
  }

  async onModuleDestroy(): Promise<void> {
    await this.prisma.$disconnect();
  }
}
