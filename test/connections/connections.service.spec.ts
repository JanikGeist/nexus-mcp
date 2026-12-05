import { NotFoundException } from "@nestjs/common";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { OutboxService } from "@nexusofconstructs/messaging";
import type { PrismaService } from "../../src/prisma/prisma.service";
import type { TokenExchanger } from "../../src/auth/token-exchange";
import type { ToolRegistry } from "../../src/tools/tool-registry";
import type { ApprovalService } from "../../src/approvals/approval.service";
import { loadMcpConfig } from "../../src/config/mcp-config";
import {
  ConnectionsService,
  SEND_NOTIFICATION_COMMAND,
} from "../../src/connections/connections.service";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";

function row(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    userId: "sub-1",
    clientId: CLAUDE,
    clientName: null,
    redirectHost: null,
    status: "PENDING",
    activatedAt: null,
    blockedAt: null,
    lastScopes: "openid nexus:read",
    scopeOverrides: [],
    firstSeen: new Date("2026-10-05T08:00:00.000Z"),
    lastSeen: new Date("2026-10-05T09:00:00.000Z"),
    ...over,
  };
}

describe("ConnectionsService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let outbox: DeepMockProxy<OutboxService>;
  let exchanger: DeepMockProxy<TokenExchanger>;
  let registry: DeepMockProxy<ToolRegistry>;
  let approvals: DeepMockProxy<ApprovalService>;
  let service: ConnectionsService;
  const now = new Date("2026-10-05T10:00:00.000Z");

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    outbox = mockDeep<OutboxService>();
    exchanger = mockDeep<TokenExchanger>();
    registry = mockDeep<ToolRegistry>();
    approvals = mockDeep<ApprovalService>();
    // Loaded tools need nexus:read and todos:write.
    registry.operations.mockReturnValue([
      { scope: "nexus:read" },
      { scope: "todos:write" },
      { scope: "todos:write" },
    ] as never);
    prisma.$transaction.mockImplementation(((arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as Promise<unknown>[])) as never);
    service = new ConnectionsService(
      prisma as unknown as PrismaService,
      outbox as unknown as OutboxService,
      exchanger as unknown as TokenExchanger,
      registry as unknown as ToolRegistry,
      approvals as unknown as ApprovalService,
      loadMcpConfig(process.env),
    );
  });

  describe("touch", () => {
    it("only bumps lastSeen for a known client", async () => {
      prisma.connection.updateMany.mockResolvedValue({ count: 1 });
      await service.touch("sub-1", CLAUDE, ["openid", "nexus:read"], now);
      expect(prisma.connection.updateMany).toHaveBeenCalledWith({
        where: { userId: "sub-1", clientId: CLAUDE },
        data: { lastSeen: now, lastScopes: "openid nexus:read" },
      });
      expect(prisma.connection.create).not.toHaveBeenCalled();
      expect(outbox.enqueueCommand).not.toHaveBeenCalled();
    });

    it("writes lastSeen at most once a minute per connection while the scopes stay the same", async () => {
      prisma.connection.updateMany.mockResolvedValue({ count: 1 });
      const at = (ms: number) => new Date(now.getTime() + ms);
      await service.touch("sub-1", CLAUDE, ["nexus:read"], now);
      await service.touch("sub-1", CLAUDE, ["nexus:read"], at(1_000));
      await service.touch("sub-1", CLAUDE, ["nexus:read"], at(59_999));
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(1);

      // Another client or user is its own connection.
      await service.touch("sub-1", "https://other.test/meta", [], at(2_000));
      await service.touch("sub-2", CLAUDE, ["nexus:read"], at(2_000));
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(3);

      await service.touch("sub-1", CLAUDE, ["nexus:read"], at(60_000));
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(4);
      expect(prisma.connection.updateMany).toHaveBeenLastCalledWith({
        where: { userId: "sub-1", clientId: CLAUDE },
        data: { lastSeen: at(60_000), lastScopes: "nexus:read" },
      });
    });

    it("writes at once when the token's scopes changed", async () => {
      prisma.connection.updateMany.mockResolvedValue({ count: 1 });
      await service.touch("sub-1", CLAUDE, ["nexus:read"], now);
      await service.touch("sub-1", CLAUDE, ["nexus:read", "todos:write"], now);
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(2);
      expect(prisma.connection.updateMany).toHaveBeenLastCalledWith({
        where: { userId: "sub-1", clientId: CLAUDE },
        data: { lastSeen: now, lastScopes: "nexus:read todos:write" },
      });
    });

    it("doesn't throttle after a failed write, and writes again once the user's connections were removed", async () => {
      prisma.connection.updateMany.mockRejectedValueOnce(new Error("down"));
      await service.touch("sub-1", CLAUDE, [], now);
      prisma.connection.updateMany.mockResolvedValue({ count: 1 });
      await service.touch("sub-1", CLAUDE, [], now);
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(2);

      prisma.connection.deleteMany.mockResolvedValue({ count: 1 });
      await service.removeUser(prisma as never, "sub-1");
      prisma.connection.updateMany.mockResolvedValue({ count: 0 });
      prisma.connection.create.mockResolvedValue(row() as never);
      await service.touch("sub-1", CLAUDE, [], now);
      expect(prisma.connection.create).toHaveBeenCalledTimes(1);
    });

    it("records a new client as PENDING and tells the user in the same transaction", async () => {
      prisma.connection.updateMany.mockResolvedValue({ count: 0 });
      prisma.connection.create.mockResolvedValue(row() as never);

      await service.touch("sub-1", CLAUDE, ["nexus:read"], now);

      expect(prisma.connection.create).toHaveBeenCalledWith({
        data: {
          userId: "sub-1",
          clientId: CLAUDE,
          status: "PENDING",
          lastScopes: "nexus:read",
          firstSeen: now,
          lastSeen: now,
        },
      });
      const [key, data, options] = outbox.enqueueCommand.mock.calls[0]!;
      expect(key).toBe(SEND_NOTIFICATION_COMMAND);
      expect(options).toEqual({ tx: prisma });
      expect(data).toMatchObject({
        recipientType: "user",
        recipientUserId: "sub-1",
        channels: ["browser", "ntfy", "email", "discord"],
        message: { title: "New AI connection" },
        data: { connectionId: ID, url: "https://nexus.test/ai" },
      });
      expect((data as { message: { body: string } }).message.body).toBe(
        "claude.ai connected to your Nexus account. It can't do anything until you confirm it at https://nexus.test/ai. If this wasn't you, disconnect it there.",
      );
    });

    it("ignores a parallel first call and swallows other errors", async () => {
      prisma.connection.updateMany.mockResolvedValue({ count: 0 });
      prisma.connection.create.mockRejectedValueOnce({ code: "P2002" });
      await expect(service.touch("sub-1", CLAUDE)).resolves.toBeUndefined();
      prisma.connection.updateMany.mockRejectedValueOnce(new Error("db down"));
      await expect(service.touch("sub-1", CLAUDE)).resolves.toBeUndefined();
    });
  });

  it("lists the user's connections as views", async () => {
    prisma.connection.findMany.mockResolvedValue([row()] as never);
    await expect(service.list("sub-1")).resolves.toEqual({
      items: [
        {
          id: ID,
          clientId: CLAUDE,
          clientHost: "claude.ai",
          status: "PENDING",
          connectedAt: "2026-10-05T08:00:00.000Z",
          lastUsedAt: "2026-10-05T09:00:00.000Z",
          activatedAt: null,
          blockedAt: null,
          permissions: [
            {
              scope: "nexus:read",
              label: "Read your Nexus data",
              granted: true,
              enabled: true,
            },
            {
              scope: "todos:write",
              label: "Create and change your todos",
              granted: false,
              enabled: true,
            },
          ],
        },
      ],
    });
    expect(prisma.connection.findMany).toHaveBeenCalledWith({
      where: { userId: "sub-1" },
      orderBy: { firstSeen: "desc" },
      include: { scopeOverrides: true },
    });
  });

  describe("setStatus", () => {
    it("confirms (ACTIVE) and clears a block", async () => {
      prisma.connection.findFirst.mockResolvedValue(row() as never);
      prisma.connection.update.mockResolvedValue(
        row({ status: "ACTIVE", activatedAt: now }) as never,
      );
      const view = await service.setStatus("sub-1", ID, "ACTIVE", now);
      expect(prisma.connection.update).toHaveBeenCalledWith({
        where: { id: ID },
        data: { status: "ACTIVE", activatedAt: now, blockedAt: null },
        include: { scopeOverrides: true },
      });
      expect(view.status).toBe("ACTIVE");
      expect(exchanger.evict).not.toHaveBeenCalled();
    });

    it("disconnects (BLOCKED) and forgets the client's cached API tokens", async () => {
      prisma.connection.findFirst.mockResolvedValue(
        row({ status: "ACTIVE" }) as never,
      );
      prisma.connection.update.mockResolvedValue(
        row({ status: "BLOCKED", blockedAt: now }) as never,
      );
      await service.setStatus("sub-1", ID, "BLOCKED", now);
      expect(prisma.connection.update).toHaveBeenCalledWith({
        where: { id: ID },
        data: { status: "BLOCKED", blockedAt: now },
        include: { scopeOverrides: true },
      });
      expect(exchanger.evict).toHaveBeenCalledWith("sub-1", CLAUDE);
      expect(approvals.cancelFor).toHaveBeenCalledWith("sub-1", CLAUDE);
    });

    it("is a 404 for another user's connection", async () => {
      prisma.connection.findFirst.mockResolvedValue(null);
      await expect(
        service.setStatus("sub-2", ID, "ACTIVE"),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.connection.findFirst).toHaveBeenCalledWith({
        where: { id: ID, userId: "sub-2" },
      });
      expect(prisma.connection.update).not.toHaveBeenCalled();
    });
  });

  describe("setPermission", () => {
    beforeEach(() => {
      prisma.connection.findFirst.mockResolvedValue(row() as never);
    });

    it("switches a permission off and drops the client's cached tokens", async () => {
      prisma.connection.findUniqueOrThrow.mockResolvedValue(
        row({ scopeOverrides: [{ scope: "todos:write" }] }) as never,
      );
      const view = await service.setPermission(
        "sub-1",
        ID,
        "todos:write",
        false,
      );
      expect(prisma.scopeOverride.upsert).toHaveBeenCalledWith({
        where: {
          connectionId_scope: { connectionId: ID, scope: "todos:write" },
        },
        create: { connectionId: ID, scope: "todos:write" },
        update: {},
      });
      expect(exchanger.evict).toHaveBeenCalledWith("sub-1", CLAUDE);
      expect(
        view.permissions.find((p) => p.scope === "todos:write"),
      ).toMatchObject({
        enabled: false,
      });
    });

    it("switches it back on", async () => {
      prisma.connection.findUniqueOrThrow.mockResolvedValue(row() as never);
      await service.setPermission("sub-1", ID, "todos:write", true);
      expect(prisma.scopeOverride.deleteMany).toHaveBeenCalledWith({
        where: { connectionId: ID, scope: "todos:write" },
      });
      expect(prisma.scopeOverride.upsert).not.toHaveBeenCalled();
    });

    it("is a 404 for an unknown permission or someone else's connection", async () => {
      await expect(
        service.setPermission("sub-1", ID, "files:delete", false),
      ).rejects.toBeInstanceOf(NotFoundException);
      prisma.connection.findFirst.mockResolvedValue(null);
      await expect(
        service.setPermission("sub-2", ID, "todos:write", false),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.scopeOverride.upsert).not.toHaveBeenCalled();
    });
  });

  it("blocks every connection, records blockedSince and evicts all cached tokens", async () => {
    prisma.connection.updateMany.mockReturnValue({ count: 2 } as never);
    prisma.userState.upsert.mockReturnValue({} as never);
    await expect(service.blockAll("sub-1", now)).resolves.toEqual({
      blocked: 2,
    });
    expect(prisma.connection.updateMany).toHaveBeenCalledWith({
      where: { userId: "sub-1", status: { not: "BLOCKED" } },
      data: { status: "BLOCKED", blockedAt: now },
    });
    expect(prisma.userState.upsert).toHaveBeenCalledWith({
      where: { userId: "sub-1" },
      create: { userId: "sub-1", blockedSince: now },
      update: { blockedSince: now },
    });
    expect(exchanger.evict).toHaveBeenCalledWith("sub-1");
    expect(approvals.cancelFor).toHaveBeenCalledWith("sub-1");
  });

  it("removes everything of a deleted user", async () => {
    prisma.connection.deleteMany.mockReturnValue({ count: 2 } as never);
    prisma.userState.deleteMany.mockReturnValue({ count: 1 } as never);
    prisma.riskAcknowledgment.deleteMany.mockReturnValue({ count: 1 } as never);
    prisma.activityLog.deleteMany.mockReturnValue({ count: 4 } as never);
    prisma.approval.deleteMany.mockReturnValue({ count: 1 } as never);
    await expect(service.removeUser(prisma, "sub-1")).resolves.toBe(2);
    for (const table of [
      prisma.connection,
      prisma.userState,
      prisma.riskAcknowledgment,
      prisma.activityLog,
      prisma.approval,
    ]) {
      expect(table.deleteMany).toHaveBeenCalledWith({
        where: { userId: "sub-1" },
      });
    }
  });
});
