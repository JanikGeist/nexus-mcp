import { BadRequestException } from "@nestjs/common";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { PrismaService } from "../../src/prisma/prisma.service";
import {
  ActivityService,
  RETENTION_DAYS,
} from "../../src/connections/activity.service";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";

const row = (n: number) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  userId: "sub-1",
  clientId: CLAUDE,
  tool: "todos_list",
  outcome: "OK",
  status: 200,
  createdAt: new Date(`2026-10-05T10:0${n}:00.000Z`),
});

describe("ActivityService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let service: ActivityService;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    service = new ActivityService(prisma as unknown as PrismaService);
  });

  it("records a call without arguments and never throws", async () => {
    await service.record({
      userId: "sub-1",
      clientId: CLAUDE,
      tool: "todos_create",
      outcome: "SWITCHED_OFF",
    });
    expect(prisma.activityLog.create).toHaveBeenCalledWith({
      data: {
        userId: "sub-1",
        clientId: CLAUDE,
        tool: "todos_create",
        outcome: "SWITCHED_OFF",
        status: null,
      },
    });
    prisma.activityLog.create.mockRejectedValueOnce(new Error("db down"));
    await expect(
      service.record({
        userId: "sub-1",
        clientId: CLAUDE,
        tool: "x",
        outcome: "OK",
      }),
    ).resolves.toBeUndefined();
  });

  it("pages newest first with an opaque cursor, filtered by agent", async () => {
    prisma.activityLog.findMany.mockResolvedValueOnce([
      row(3),
      row(2),
      row(1),
    ] as never);
    const first = await service.list("sub-1", { limit: 2, clientId: CLAUDE });
    expect(first.items.map((i) => i.id)).toEqual([row(3).id, row(2).id]);
    expect(first.items[0]).toEqual({
      id: row(3).id,
      at: "2026-10-05T10:03:00.000Z",
      clientId: CLAUDE,
      clientHost: "claude.ai",
      tool: "todos_list",
      outcome: "OK",
      status: 200,
    });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(prisma.activityLog.findMany).toHaveBeenCalledWith({
      where: { userId: "sub-1", clientId: CLAUDE },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 3,
    });

    prisma.activityLog.findMany.mockResolvedValueOnce([row(1)] as never);
    const second = await service.list("sub-1", {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second).toEqual({
      items: [expect.objectContaining({ id: row(1).id })],
      nextCursor: null,
    });
    expect(prisma.activityLog.findMany.mock.calls[1]![0]!.where).toEqual({
      userId: "sub-1",
      OR: [
        { createdAt: { lt: row(2).createdAt } },
        { createdAt: row(2).createdAt, id: { lt: row(2).id } },
      ],
    });
  });

  it("lists the tools of a client's successful calls since a time, only among the given ones", async () => {
    prisma.activityLog.findMany.mockResolvedValue([
      { tool: "todos_complete" },
      { tool: "todos_update" },
    ] as never);
    const since = new Date("2026-10-05T10:00:00.000Z");
    expect(
      await service.recentTools("sub-1", CLAUDE, since, [
        "todos_complete",
        "todos_update",
      ]),
    ).toEqual(["todos_complete", "todos_update"]);
    expect(prisma.activityLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "sub-1",
          clientId: CLAUDE,
          outcome: "OK",
          tool: { in: ["todos_complete", "todos_update"] },
          createdAt: { gte: since },
        },
      }),
    );
    prisma.activityLog.findMany.mockClear();
    expect(await service.recentTools("sub-1", CLAUDE, since, [])).toEqual([]);
    expect(prisma.activityLog.findMany).not.toHaveBeenCalled();
  });

  it("rejects a cursor it didn't issue", async () => {
    await expect(
      service.list("sub-1", { cursor: "bm9wZQ" }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it(`removes rows older than ${RETENTION_DAYS} days`, async () => {
    service.now = () => new Date("2026-10-05T00:00:00.000Z");
    prisma.activityLog.deleteMany.mockResolvedValue({ count: 7 });
    await expect(service.removeExpired()).resolves.toBe(7);
    expect(prisma.activityLog.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date("2026-07-07T00:00:00.000Z") } },
    });
  });
});
