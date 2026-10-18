import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import { MCP_CONFIG } from "../config/config.module";
import type { GateConfig } from "./gate-config";

/** How long after nexus-mcp claimed an approval its request may pass the gate. */
export const APPROVAL_PASS_WINDOW_MS = 60_000;

/**
 * Marks one approval of this user for exactly this request as passed: claimed
 * by nexus-mcp (USED) within the window and not passed before. One statement,
 * so two requests racing for the same approval can't both pass.
 */
export function consumeStatement(
  userId: string,
  requestHash: string,
  now: Date,
): Prisma.Sql {
  const since = new Date(now.getTime() - APPROVAL_PASS_WINDOW_MS);
  return Prisma.sql`
    UPDATE approvals SET gate_consumed_at = ${now}
    WHERE user_id = ${userId} AND request_hash = ${requestHash}
      AND status = 'USED' AND used_at >= ${since}
      AND gate_consumed_at IS NULL
    ORDER BY used_at LIMIT 1`;
}

type GateDb = Pick<PrismaClient, "$executeRaw" | "$queryRaw" | "$disconnect">;

/**
 * The gate's view of the approvals (TKT-130): with its own MySQL user, which may
 * read the approvals table and set only `gate_consumed_at`, it lets a sensitive
 * request through once if nexus-mcp claimed an approval for exactly that request
 * (same user, same fingerprint) within the last minute. A call nexus-mcp made
 * without an approval, or a token used directly, finds no such row.
 */
@Injectable()
export class GateApprovals implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GateApprovals.name);
  /** Replaceable in tests. */
  db: GateDb;
  now: () => Date = () => new Date();

  constructor(@Inject(MCP_CONFIG) config: GateConfig) {
    this.db = new PrismaClient({ datasourceUrl: config.databaseUrl });
  }

  /** Marks one matching approval as passed; false when there is none (left). */
  async consume(userId: string, requestHash: string): Promise<boolean> {
    const updated = await this.db.$executeRaw(
      consumeStatement(userId, requestHash, this.now()),
    );
    return updated === 1;
  }

  /**
   * Whether the gate's database user can read what it needs. A failure means
   * every sensitive call is refused, so it shows in /health, not only in logs.
   */
  async check(): Promise<boolean> {
    try {
      await this.db.$queryRaw`
        SELECT id, user_id, status, request_hash, used_at, gate_consumed_at
        FROM approvals LIMIT 0`;
      return true;
    } catch (err) {
      this.logger.error(
        `approvals can't be read (sensitive calls are refused): ${(err as Error).message}`,
      );
      return false;
    }
  }

  async onModuleInit(): Promise<void> {
    await this.check();
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.$disconnect();
  }
}
