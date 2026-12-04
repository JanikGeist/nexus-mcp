import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import type { ActivityLog, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { hostOf } from "./client-host";

export const ACTIVITY_OUTCOMES = [
  "OK",
  "TERMS",
  "PENDING",
  "BLOCKED",
  "SWITCHED_OFF",
  "PERMISSION_MISSING",
  "APPROVAL_NEEDED",
  "DENIED",
  "INVALID_INPUT",
  "API_ERROR",
  "ERROR",
] as const;
export type ActivityOutcome = (typeof ACTIVITY_OUTCOMES)[number];

export const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ActivityView {
  id: string;
  at: string;
  clientId: string;
  clientHost: string;
  tool: string;
  outcome: ActivityOutcome;
  /** HTTP status of the Nexus service, when it was called. */
  status: number | null;
}

export interface ActivityQuery {
  cursor?: string;
  limit?: number;
  clientId?: string;
}

/**
 * The activity log of the Connected AI page: one row per tool call, denied
 * ones included. Only who, which tool, when and the outcome; never arguments
 * or results. Rows older than 90 days are removed daily.
 */
@Injectable()
export class ActivityService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ActivityService.name);
  private timer: NodeJS.Timeout | undefined;
  /** Replaceable in tests. */
  now: () => Date = () => new Date();

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    void this.removeExpired();
    this.timer = setInterval(() => void this.removeExpired(), DAY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Never fails the tool call: a lost log line is logged, not thrown. */
  async record(entry: {
    userId: string;
    clientId: string;
    tool: string;
    outcome: ActivityOutcome;
    status?: number;
  }): Promise<void> {
    try {
      await this.prisma.activityLog.create({
        data: { ...entry, status: entry.status ?? null },
      });
    } catch (err) {
      this.logger.warn(
        `could not record ${entry.tool} for ${entry.userId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * The tools of this client's successful calls since `since`, oldest first,
   * limited to `tools` (the bulk-write guard counts the writes among them).
   */
  async recentTools(
    userId: string,
    clientId: string,
    since: Date,
    tools: string[],
  ): Promise<string[]> {
    if (tools.length === 0) return [];
    const rows = await this.prisma.activityLog.findMany({
      where: {
        userId,
        clientId,
        outcome: "OK",
        tool: { in: tools },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: "asc" },
      select: { tool: true },
    });
    return rows.map((row) => row.tool);
  }

  /** Newest first, cursor-paged (`{ items, nextCursor }`). */
  async list(
    userId: string,
    query: ActivityQuery,
  ): Promise<{ items: ActivityView[]; nextCursor: string | null }> {
    const limit = query.limit ?? 50;
    const where: Prisma.ActivityLogWhereInput = {
      userId,
      ...(query.clientId ? { clientId: query.clientId } : {}),
    };
    if (query.cursor) {
      const { at, id } = decodeCursor(query.cursor);
      where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: id } }];
    }
    const rows = await this.prisma.activityLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toView),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor(last.createdAt, last.id)
          : null,
    };
  }

  async removeUser(userId: string): Promise<void> {
    await this.prisma.activityLog.deleteMany({ where: { userId } });
  }

  /** Idempotent: safe to run twice, e.g. after a restart. */
  async removeExpired(): Promise<number> {
    try {
      const before = new Date(this.now().getTime() - RETENTION_DAYS * DAY_MS);
      const { count } = await this.prisma.activityLog.deleteMany({
        where: { createdAt: { lt: before } },
      });
      if (count > 0)
        this.logger.log(
          `removed ${count} activity rows older than ${RETENTION_DAYS} days`,
        );
      return count;
    } catch (err) {
      this.logger.warn(`activity cleanup failed: ${(err as Error).message}`);
      return 0;
    }
  }
}

function toView(row: ActivityLog): ActivityView {
  return {
    id: row.id,
    at: row.createdAt.toISOString(),
    clientId: row.clientId,
    clientHost: hostOf(row.clientId),
    tool: row.tool,
    outcome: row.outcome as ActivityOutcome,
    status: row.status,
  };
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string): { at: Date; id: string } {
  const [iso, id] = Buffer.from(cursor, "base64url").toString().split("|");
  const at = new Date(iso ?? "");
  if (!id || Number.isNaN(at.getTime())) {
    throw new BadRequestException("Invalid cursor");
  }
  return { at, id };
}
