import { ConflictException, NotFoundException } from "@nestjs/common";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { OutboxService } from "@janikgeist/nexus-messaging";
import type { PrismaService } from "../../src/prisma/prisma.service";
import type { ToolRegistry } from "../../src/tools/tool-registry";
import type { ApiTool } from "../../src/tools/openapi-tools";
import { loadMcpConfig } from "../../src/config/mcp-config";
import { argsHash } from "../../src/approvals/canonical";
import type { RealtimePublisher } from "../../src/approvals/realtime.publisher";
import {
  APPROVAL_TTL_MS,
  ApprovalService,
  MAX_PENDING,
  TooManyPendingError,
  fillPreview,
} from "../../src/approvals/approval.service";

const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
const TODO = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const APPROVAL = "11111111-2222-4333-8444-555555555555";
const NOW = new Date("2026-10-05T10:00:00.000Z");

const tool = {
  name: "todos.delete",
  method: "DELETE",
  sensitive: true,
  preview: { path: "/api/todos/{id}", title: "title", details: ["dueDate"] },
} as unknown as ApiTool;

const row = (over: Record<string, unknown> = {}) => ({
  id: APPROVAL,
  userId: "sub-1",
  clientId: CLAUDE,
  tool: "todos.delete",
  argsHash: argsHash({ id: TODO }),
  args: { id: TODO },
  previewPath: `/api/todos/${TODO}`,
  status: "PENDING",
  createdAt: NOW,
  expiresAt: new Date(NOW.getTime() + APPROVAL_TTL_MS),
  decidedAt: null,
  usedAt: null,
  reportedAt: null,
  ...over,
});

describe("ApprovalService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let outbox: DeepMockProxy<OutboxService>;
  let realtime: DeepMockProxy<RealtimePublisher>;
  let service: ApprovalService;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    outbox = mockDeep<OutboxService>();
    realtime = mockDeep<RealtimePublisher>();
    const registry = mockDeep<ToolRegistry>();
    registry.operations.mockReturnValue([tool]);
    prisma.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
      fn(prisma)) as never);
    service = new ApprovalService(
      prisma as unknown as PrismaService,
      outbox as unknown as OutboxService,
      realtime as unknown as RealtimePublisher,
      registry as unknown as ToolRegistry,
      loadMcpConfig(process.env),
    );
    service.now = () => NOW;
    service.sleep = async () => undefined;
  });

  describe("create", () => {
    it("stores the exact call, tells the user with server-written text and the open tabs", async () => {
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(row() as never);

      await service.create("sub-1", CLAUDE, tool, { id: TODO }, "Buy milk");

      expect(prisma.approval.create).toHaveBeenCalledWith({
        data: {
          userId: "sub-1",
          clientId: CLAUDE,
          tool: "todos.delete",
          argsHash: argsHash({ id: TODO }),
          args: { id: TODO },
          previewPath: `/api/todos/${TODO}`,
          status: "PENDING",
          createdAt: NOW,
          expiresAt: new Date(NOW.getTime() + APPROVAL_TTL_MS),
        },
      });
      const [, data, options] = outbox.enqueueCommand.mock.calls[0]!;
      expect(options).toEqual({ tx: prisma });
      expect(data).toMatchObject({
        recipientUserId: "sub-1",
        channels: ["browser", "ntfy", "email", "discord"],
        message: {
          title: "An AI agent asks for your OK",
          body: `claude.ai wants to run todos.delete on "Buy milk". Approve or deny it within 5 minutes at https://nexus.test/ai/approvals/${APPROVAL}`,
        },
        channelOverrides: {
          browser: { url: `/ai/approvals/${APPROVAL}` },
          ntfy: { click: `https://nexus.test/ai/approvals/${APPROVAL}` },
        },
      });
      expect(realtime.approvalChanged).toHaveBeenCalledWith(
        "sub-1",
        "approval.created",
        { approvalId: APPROVAL, status: "PENDING" },
      );
    });

    it(`refuses a ${MAX_PENDING + 1}th waiting approval`, async () => {
      prisma.approval.count.mockResolvedValue(MAX_PENDING);
      await expect(
        service.create("sub-1", CLAUDE, tool, { id: TODO }, undefined),
      ).rejects.toBeInstanceOf(TooManyPendingError);
      expect(prisma.approval.create).not.toHaveBeenCalled();
      expect(outbox.enqueueCommand).not.toHaveBeenCalled();
    });

    it("never builds a preview path that leaves its segment", () => {
      expect(() => fillPreview("/api/todos/{id}", { id: "../admin" })).toThrow(
        /not a valid value/,
      );
    });
  });

  it("finds the live approval of the same call by its argument hash, key order aside", async () => {
    prisma.approval.findFirst.mockResolvedValue(row() as never);
    await service.findLive("sub-1", CLAUDE, tool, { b: 1, a: 2 });
    expect(prisma.approval.findFirst).toHaveBeenCalledWith({
      where: {
        userId: "sub-1",
        clientId: CLAUDE,
        tool: "todos.delete",
        argsHash: argsHash({ a: 2, b: 1 }),
        status: { in: ["PENDING", "APPROVED"] },
        expiresAt: { gt: NOW },
      },
      orderBy: { createdAt: "desc" },
    });
  });

  describe("takeOutcome", () => {
    it("hands out a recent refusal of the same call once", async () => {
      prisma.approval.findFirst.mockResolvedValue(
        row({ status: "DENIED" }) as never,
      );
      prisma.approval.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.takeOutcome("sub-1", CLAUDE, tool, { id: TODO }),
      ).resolves.toMatchObject({ status: "DENIED" });
      expect(prisma.approval.findFirst).toHaveBeenCalledWith({
        where: {
          userId: "sub-1",
          clientId: CLAUDE,
          tool: "todos.delete",
          argsHash: argsHash({ id: TODO }),
          status: { in: ["DENIED", "EXPIRED", "CANCELLED"] },
          reportedAt: null,
          createdAt: { gt: new Date(NOW.getTime() - 2 * APPROVAL_TTL_MS) },
        },
        orderBy: { createdAt: "desc" },
      });
      expect(prisma.approval.updateMany).toHaveBeenCalledWith({
        where: { id: APPROVAL, reportedAt: null },
        data: { reportedAt: NOW },
      });
    });

    it("gives nothing when a parallel call already told it", async () => {
      prisma.approval.findFirst.mockResolvedValue(
        row({ status: "DENIED" }) as never,
      );
      prisma.approval.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.takeOutcome("sub-1", CLAUDE, tool, { id: TODO }),
      ).resolves.toBeNull();
    });
  });

  describe("claim", () => {
    it("turns APPROVED into USED once and hands out the stored arguments", async () => {
      prisma.approval.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.approval.findUnique.mockResolvedValue(
        row({ status: "USED" }) as never,
      );
      await expect(service.claim(APPROVAL)).resolves.toEqual({ id: TODO });
      expect(prisma.approval.updateMany).toHaveBeenCalledWith({
        where: { id: APPROVAL, status: "APPROVED", expiresAt: { gt: NOW } },
        data: { status: "USED", usedAt: NOW },
      });
      expect(realtime.approvalChanged).toHaveBeenCalledWith(
        "sub-1",
        "approval.used",
        { approvalId: APPROVAL, status: "USED" },
      );
    });

    it("gives nothing to the second caller", async () => {
      prisma.approval.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.claim(APPROVAL)).resolves.toBeUndefined();
      expect(realtime.approvalChanged).not.toHaveBeenCalled();
    });
  });

  describe("decide", () => {
    it("approves a waiting approval and restarts its clock for the agent's retry", async () => {
      prisma.approval.findFirst.mockResolvedValue(row() as never);
      prisma.approval.updateMany.mockResolvedValue({ count: 1 });
      await service.decide("sub-1", APPROVAL, "APPROVED");
      expect(prisma.approval.updateMany).toHaveBeenCalledWith({
        where: {
          id: APPROVAL,
          userId: "sub-1",
          status: "PENDING",
          expiresAt: { gt: NOW },
        },
        data: {
          status: "APPROVED",
          decidedAt: NOW,
          expiresAt: new Date(NOW.getTime() + APPROVAL_TTL_MS),
        },
      });
      expect(realtime.approvalChanged).toHaveBeenCalledWith(
        "sub-1",
        "approval.decided",
        { approvalId: APPROVAL, status: "APPROVED" },
      );
    });

    it("is a 404 for someone else's approval", async () => {
      prisma.approval.findFirst.mockResolvedValue(null);
      await expect(
        service.decide("sub-2", APPROVAL, "APPROVED"),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.approval.updateMany).not.toHaveBeenCalled();
    });

    it("is a 409 once it was decided, expired or cancelled", async () => {
      prisma.approval.findFirst.mockResolvedValue(
        row({ status: "DENIED" }) as never,
      );
      prisma.approval.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.decide("sub-1", APPROVAL, "APPROVED"),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  it("shows the preview fields of the tool and the filled read route", async () => {
    prisma.approval.findFirst.mockResolvedValue(row() as never);
    await expect(service.get("sub-1", APPROVAL)).resolves.toMatchObject({
      tool: "todos.delete",
      clientHost: "claude.ai",
      args: { id: TODO },
      preview: {
        title: "title",
        details: ["dueDate"],
        url: `/api/todos/${TODO}`,
      },
      status: "PENDING",
    });
  });

  it("cancels a disconnected client's live approvals", async () => {
    prisma.approval.updateMany.mockResolvedValue({ count: 2 });
    await service.cancelFor("sub-1", CLAUDE);
    expect(prisma.approval.updateMany).toHaveBeenCalledWith({
      where: {
        userId: "sub-1",
        clientId: CLAUDE,
        status: { in: ["PENDING", "APPROVED"] },
      },
      data: { status: "CANCELLED", decidedAt: NOW },
    });
  });

  it("expires live approvals past their time", async () => {
    prisma.approval.updateMany.mockResolvedValue({ count: 3 });
    await expect(service.expireOld()).resolves.toBe(3);
    expect(prisma.approval.updateMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["PENDING", "APPROVED"] },
        expiresAt: { lte: NOW },
      },
      data: { status: "EXPIRED" },
    });
  });

  it("waits until the user decides", async () => {
    prisma.approval.findUnique
      .mockResolvedValueOnce(row() as never)
      .mockResolvedValueOnce(row() as never)
      .mockResolvedValueOnce(row({ status: "APPROVED" }) as never);
    await expect(
      service.waitForDecision(APPROVAL, 25_000),
    ).resolves.toMatchObject({ status: "APPROVED" });
    expect(prisma.approval.findUnique).toHaveBeenCalledTimes(3);
  });
});
