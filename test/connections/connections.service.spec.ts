import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { PrismaService } from "../../src/prisma/prisma.service";
import { ConnectionsService } from "../../src/connections/connections.service";

describe("ConnectionsService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let service: ConnectionsService;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    service = new ConnectionsService(prisma as unknown as PrismaService);
  });

  it("creates the connection on first use and only bumps lastSeen afterwards", async () => {
    const now = new Date("2026-10-04T12:00:00Z");
    await service.touch("sub-1", "https://claude.ai/meta", now);
    expect(prisma.connection.upsert).toHaveBeenCalledWith({
      where: {
        userId_clientId: {
          userId: "sub-1",
          clientId: "https://claude.ai/meta",
        },
      },
      create: {
        userId: "sub-1",
        clientId: "https://claude.ai/meta",
        firstSeen: now,
        lastSeen: now,
      },
      update: { lastSeen: now },
    });
  });

  it("never fails the request when the write fails", async () => {
    prisma.connection.upsert.mockRejectedValue(new Error("db down"));
    await expect(service.touch("sub-1", "c")).resolves.toBeUndefined();
  });

  it("removes every connection of a user", async () => {
    prisma.connection.deleteMany.mockResolvedValue({ count: 2 });
    await expect(service.removeUser("sub-1")).resolves.toBe(2);
    expect(prisma.connection.deleteMany).toHaveBeenCalledWith({
      where: { userId: "sub-1" },
    });
  });
});
