import { createHash } from "node:crypto";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { OutboxService } from "@nexusofconstructs/messaging";
import type { PrismaService } from "../../src/prisma/prisma.service";
import type { ToolRegistry } from "../../src/tools/tool-registry";
import type { ApiTool } from "../../src/tools/openapi-tools";
import { loadMcpConfig } from "../../src/config/mcp-config";
import { argsHash } from "../../src/approvals/canonical";
import type { RealtimePublisher } from "../../src/approvals/realtime.publisher";
import {
  APPROVAL_RETENTION_MS,
  APPROVAL_TTL_MS,
  BULK_WRITE_LIMIT,
  BULK_WRITE_TOOL,
  BULK_WRITE_WINDOW_MS,
  ApprovalService,
  MAX_PENDING,
  TooManyPendingError,
  describeItems,
  fillPreview,
  previewPaths,
} from "../../src/approvals/approval.service";

const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
const TODO = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const TODO2 = "4a7d2f3b-9c2e-4d4f-8a11-1b2c3d4e5f60";
const APPROVAL = "11111111-2222-4333-8444-555555555555";
const NOW = new Date("2026-10-05T10:00:00.000Z");

const tool = {
  name: "todos_delete",
  method: "DELETE",
  sensitive: true,
  preview: { path: "/api/todos/{id}", title: "title", details: ["dueDate"] },
} as unknown as ApiTool;

const row = (over: Record<string, unknown> = {}) => ({
  id: APPROVAL,
  userId: "sub-1",
  clientId: CLAUDE,
  tool: "todos_delete",
  argsHash: argsHash({ id: TODO }),
  args: { id: TODO },
  previewPath: `/api/todos/${TODO}`,
  status: "PENDING",
  createdAt: NOW,
  expiresAt: new Date(NOW.getTime() + APPROVAL_TTL_MS),
  decidedAt: null,
  usedAt: null,
  previewPaths: null,
  approveTokenHash: null,
  denyTokenHash: null,
  decidedVia: null,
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

      await service.create("sub-1", CLAUDE, tool, { id: TODO }, ["Buy milk"]);

      expect(prisma.approval.create).toHaveBeenCalledWith({
        data: {
          userId: "sub-1",
          clientId: CLAUDE,
          tool: "todos_delete",
          argsHash: argsHash({ id: TODO }),
          args: { id: TODO },
          previewPath: `/api/todos/${TODO}`,
          status: "PENDING",
          createdAt: NOW,
          expiresAt: new Date(NOW.getTime() + APPROVAL_TTL_MS),
          approveTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          denyTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      });
      const [, data, options] = outbox.enqueueCommand.mock.calls[0]!;
      expect(options).toEqual({ tx: prisma });
      expect(data).toMatchObject({
        recipientUserId: "sub-1",
        channels: ["browser", "ntfy"],
        message: {
          title: "An AI agent asks for your OK",
          body: `claude.ai wants to run todos_delete on "Buy milk". Approve or deny it within 5 minutes at https://nexus.test/ai/approvals/${APPROVAL}. Only approve on nexus.test.`,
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

    it("stores a bulk-write approval with the recent tools, a fixed hash and its own text", async () => {
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(
        row({ tool: BULK_WRITE_TOOL }) as never,
      );
      const recent = [
        ...Array.from({ length: 8 }, () => "todos_complete"),
        "todos_update",
        "todos_update",
      ];

      await service.createBulk("sub-1", CLAUDE, recent);

      expect(prisma.approval.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tool: BULK_WRITE_TOOL,
          // The same for every bulk approval, so a retry finds the waiting one.
          argsHash: argsHash({}),
          args: {
            recentTools: recent,
            limit: BULK_WRITE_LIMIT,
            windowSeconds: 120,
          },
          previewPath: "",
        }),
      });
      const [, data] = outbox.enqueueCommand.mock.calls[0]!;
      expect(data).toMatchObject({
        message: {
          body: `claude.ai has changed 10 items within 2 minutes and asks to keep going (todos_complete x8, todos_update x2). Approve or deny it within 5 minutes at https://nexus.test/ai/approvals/${APPROVAL}. Only approve on nexus.test.`,
        },
      });
    });

    it("shows a bulk-write approval on the page without an item to read", async () => {
      prisma.approval.findFirst.mockResolvedValue(
        row({
          tool: BULK_WRITE_TOOL,
          args: { recentTools: ["todos_complete"] },
          previewPath: "",
        }) as never,
      );
      const view = await service.get("sub-1", APPROVAL);
      expect(view).toMatchObject({
        tool: BULK_WRITE_TOOL,
        args: { recentTools: ["todos_complete"] },
        preview: { url: "", urls: [""], details: [] },
      });
    });

    it("finds the last bulk-write approval the user let through, within the window only", async () => {
      prisma.approval.findFirst.mockResolvedValue({ usedAt: NOW } as never);
      expect(await service.lastBulkUnlock("sub-1", CLAUDE)).toEqual(NOW);
      expect(prisma.approval.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: "sub-1",
            clientId: CLAUDE,
            tool: BULK_WRITE_TOOL,
            status: "USED",
            usedAt: { gt: new Date(NOW.getTime() - BULK_WRITE_WINDOW_MS) },
          },
        }),
      );
      prisma.approval.findFirst.mockResolvedValue(null);
      expect(await service.lastBulkUnlock("sub-1", CLAUDE)).toBeNull();
    });

    it("looks for a waiting or usable bulk-write approval of this client only, and for the latest of any state", async () => {
      prisma.approval.findFirst.mockResolvedValue(null);
      await service.findLiveBulk("sub-1", CLAUDE);
      expect(prisma.approval.findFirst).toHaveBeenLastCalledWith({
        where: {
          userId: "sub-1",
          clientId: CLAUDE,
          tool: BULK_WRITE_TOOL,
          status: { in: ["PENDING", "APPROVED"] },
          expiresAt: { gt: NOW },
        },
        orderBy: { createdAt: "desc" },
      });
      await service.findLatestBulk("sub-1", CLAUDE);
      expect(prisma.approval.findFirst).toHaveBeenLastCalledWith({
        where: {
          userId: "sub-1",
          clientId: CLAUDE,
          tool: BULK_WRITE_TOOL,
          createdAt: { gt: new Date(NOW.getTime() - 2 * APPROVAL_TTL_MS) },
        },
        orderBy: { createdAt: "desc" },
      });
    });

    it(`refuses a ${MAX_PENDING + 1}th waiting approval`, async () => {
      prisma.approval.count.mockResolvedValue(MAX_PENDING);
      await expect(
        service.create("sub-1", CLAUDE, tool, { id: TODO }, []),
      ).rejects.toBeInstanceOf(TooManyPendingError);
      expect(prisma.approval.create).not.toHaveBeenCalled();
      expect(outbox.enqueueCommand).not.toHaveBeenCalled();
    });

    const batchTool = {
      ...tool,
      name: "todos_delete_many",
      method: "POST",
      preview: { ...tool.preview, path: "/api/todos/{ids}", list: "ids" },
    } as unknown as ApiTool;

    it("stores one read route per item of a batch and names them in the notification", async () => {
      const ids = [TODO, APPROVAL, "22222222-3333-4444-8555-666666666666"];
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(
        row({ tool: "todos_delete_many" }) as never,
      );

      await service.create("sub-1", CLAUDE, batchTool, { ids }, ["A", "B"]);

      const data = prisma.approval.create.mock.calls[0]![0].data;
      expect(data.previewPath).toBe(`/api/todos/${TODO}`);
      expect(data.previewPaths).toEqual(ids.map((id) => `/api/todos/${id}`));
      const [, command] = outbox.enqueueCommand.mock.calls[0]!;
      expect((command as { message: { body: string } }).message.body).toContain(
        'wants to run todos_delete_many on 3 items: "A", "B" and 1 more.',
      );
    });

    it("stores only token hashes and sends the tokens once, as ntfy buttons", async () => {
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(row() as never);
      await service.create("sub-1", CLAUDE, tool, { id: TODO }, ["Buy milk"]);

      const data = prisma.approval.create.mock.calls[0]![0].data;
      const [, command] = outbox.enqueueCommand.mock.calls[0]!;
      const ntfy = (
        command as {
          channelOverrides: {
            ntfy: {
              actions: Array<{
                label: string;
                url: string;
                headers?: { Authorization: string };
              }>;
            };
          };
        }
      ).channelOverrides.ntfy;
      expect(ntfy.actions.map((a) => a.label)).toEqual([
        "Approve",
        "Deny",
        "Show details",
      ]);
      const [approveAction, denyAction, view] = ntfy.actions;
      expect(approveAction!.url).toBe(
        `https://nexus.test/api/mcp/approval-actions/${APPROVAL}/approve`,
      );
      expect(denyAction!.url).toBe(
        `https://nexus.test/api/mcp/approval-actions/${APPROVAL}/deny`,
      );
      expect(view!.url).toBe(`https://nexus.test/ai/approvals/${APPROVAL}`);
      const token = (action: typeof approveAction) =>
        action!.headers!.Authorization.replace(/^Bearer /, "");
      expect(data.approveTokenHash).toBe(
        createHash("sha256").update(token(approveAction)).digest("hex"),
      );
      expect(data.denyTokenHash).toBe(
        createHash("sha256").update(token(denyAction)).digest("hex"),
      );
      expect(JSON.stringify(data)).not.toContain(token(approveAction));
      expect(approveAction!.url).not.toContain(token(approveAction));
    });

    it("sends e-mail and Discord a generic text and the link, no titles and no arguments", async () => {
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(row() as never);
      await service.create("sub-1", CLAUDE, tool, { id: TODO }, ["Buy milk"]);

      expect(outbox.enqueueCommand).toHaveBeenCalledTimes(2);
      const [, own] = outbox.enqueueCommand.mock.calls[0]!;
      const [, outside, options] = outbox.enqueueCommand.mock.calls[1]!;
      expect(options).toEqual({ tx: prisma });
      expect(own).toMatchObject({ channels: ["browser", "ntfy"] });
      expect(outside).toMatchObject({
        recipientUserId: "sub-1",
        channels: ["email", "discord"],
        message: {
          title: "An AI action is waiting for your approval",
          body: `An AI action is waiting for your approval. Review it within 5 minutes at https://nexus.test/ai/approvals/${APPROVAL}. Only approve on nexus.test.`,
        },
      });
      const text = JSON.stringify(outside);
      expect(text).not.toContain("Buy milk");
      expect(text).not.toContain("todos_delete");
      expect(text).not.toContain("claude.ai");
      expect(outside).not.toHaveProperty("channelOverrides");
    });

    it.each([
      [
        "a batch",
        () =>
          service.create("sub-1", CLAUDE, batchTool, { ids: [TODO, TODO2] }, [
            "A",
            "B",
          ]),
      ],
      [
        "the bulk-write guard's approval",
        () => service.createBulk("sub-1", CLAUDE, ["todos_complete"]),
      ],
    ])(
      "%s can't be approved or denied from the phone: no tokens stored, only Review",
      async (_label, create) => {
        prisma.approval.count.mockResolvedValue(0);
        prisma.approval.create.mockResolvedValue(row() as never);
        await create();

        const data = prisma.approval.create.mock.calls[0]![0].data;
        expect(data.approveTokenHash).toBeNull();
        expect(data.denyTokenHash).toBeNull();
        const [, command] = outbox.enqueueCommand.mock.calls[0]!;
        const actions = (
          command as {
            channelOverrides: { ntfy: { actions: Array<{ label: string }> } };
          }
        ).channelOverrides.ntfy.actions;
        expect(actions.map((a) => a.label)).toEqual(["Review"]);
        expect(JSON.stringify(command)).not.toContain("approval-actions");
      },
    );

    it("adds the consequence to the notification", async () => {
      prisma.approval.count.mockResolvedValue(0);
      prisma.approval.create.mockResolvedValue(row() as never);
      await service.create(
        "sub-1",
        CLAUDE,
        tool,
        { id: TODO },
        ["Pancakes"],
        "3 meal plan entries become one-off items",
      );
      const [, command] = outbox.enqueueCommand.mock.calls[0]!;
      expect((command as { message: { body: string } }).message.body).toContain(
        'on "Pancakes" (3 meal plan entries become one-off items). Approve',
      );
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
        tool: "todos_delete",
        argsHash: argsHash({ a: 2, b: 1 }),
        status: { in: ["PENDING", "APPROVED"] },
        expiresAt: { gt: NOW },
      },
      orderBy: { createdAt: "desc" },
    });
  });

  it.each([
    [["A"], 1, ' on "A"'],
    [[], 1, ""],
    [["A", "B", "C", "D"], 5, ' on 5 items: "A", "B", "C" and 2 more'],
    [["A", "B"], 2, ' on 2 items: "A", "B"'],
    [[], 4, " on 4 items"],
  ])("describes %j of %d items as %j", (titles, count, text) => {
    expect(describeItems(titles, count)).toBe(text);
  });

  it("refuses a list preview without a list of ids", () => {
    expect(() =>
      previewPaths(
        { path: "/api/todos/{ids}", title: "title", details: [], list: "ids" },
        { ids: [] },
      ),
    ).toThrow(/not a list of ids/);
    expect(() =>
      previewPaths(
        { path: "/api/todos/{ids}", title: "title", details: [], list: "ids" },
        { ids: ["../admin"] },
      ),
    ).toThrow(/not a valid value/);
  });

  it("shows a batch's read routes, and a single item's as a list of one", async () => {
    prisma.approval.findFirst.mockResolvedValueOnce(
      row({ previewPaths: ["/api/todos/a", "/api/todos/b"] }) as never,
    );
    await expect(service.get("sub-1", APPROVAL)).resolves.toMatchObject({
      preview: { urls: ["/api/todos/a", "/api/todos/b"] },
    });
    prisma.approval.findFirst.mockResolvedValueOnce(row() as never);
    await expect(service.get("sub-1", APPROVAL)).resolves.toMatchObject({
      preview: { urls: [`/api/todos/${TODO}`] },
    });
  });

  it("finds the newest recent approval of the same call, in any state", async () => {
    prisma.approval.findFirst.mockResolvedValue(
      row({ status: "DENIED" }) as never,
    );
    await service.findLatest("sub-1", CLAUDE, tool, { id: TODO });
    expect(prisma.approval.findFirst).toHaveBeenCalledWith({
      where: {
        userId: "sub-1",
        clientId: CLAUDE,
        tool: "todos_delete",
        argsHash: argsHash({ id: TODO }),
        createdAt: { gt: new Date(NOW.getTime() - 2 * APPROVAL_TTL_MS) },
      },
      orderBy: { createdAt: "desc" },
    });
  });

  describe("claim", () => {
    it("turns APPROVED into USED once, records the request, and hands out the stored arguments", async () => {
      prisma.approval.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.approval.findUnique.mockResolvedValue(
        row({ status: "USED" }) as never,
      );
      await expect(service.claim(APPROVAL, "a".repeat(64))).resolves.toEqual({
        id: TODO,
      });
      expect(prisma.approval.updateMany).toHaveBeenCalledWith({
        where: { id: APPROVAL, status: "APPROVED", expiresAt: { gt: NOW } },
        data: { status: "USED", usedAt: NOW, requestHash: "a".repeat(64) },
      });
      expect(realtime.approvalChanged).toHaveBeenCalledWith(
        "sub-1",
        "approval.used",
        { approvalId: APPROVAL, status: "USED" },
      );
    });

    it("stores no fingerprint when there is none", async () => {
      prisma.approval.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.approval.findUnique.mockResolvedValue(
        row({ status: "USED" }) as never,
      );
      await service.claim(APPROVAL, undefined);
      expect(prisma.approval.updateMany).toHaveBeenCalledWith({
        where: { id: APPROVAL, status: "APPROVED", expiresAt: { gt: NOW } },
        data: { status: "USED", usedAt: NOW, requestHash: null },
      });
    });

    it("gives nothing to the second caller", async () => {
      prisma.approval.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.claim(APPROVAL, "a".repeat(64)),
      ).resolves.toBeUndefined();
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
          decidedVia: "browser",
          approveTokenHash: null,
          denyTokenHash: null,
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
      tool: "todos_delete",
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

  it("deletes approvals 30 days after they ended", async () => {
    prisma.approval.deleteMany.mockResolvedValue({ count: 2 });
    await expect(service.deleteFinished()).resolves.toBe(2);
    expect(prisma.approval.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["DENIED", "EXPIRED", "USED", "CANCELLED"] },
        expiresAt: { lt: new Date(NOW.getTime() - APPROVAL_RETENTION_MS) },
      },
    });
    expect(APPROVAL_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("expires first, then deletes what ended long ago", async () => {
    prisma.approval.updateMany.mockResolvedValue({ count: 0 });
    prisma.approval.deleteMany.mockResolvedValue({ count: 0 });
    await service.housekeep();
    expect(prisma.approval.updateMany).toHaveBeenCalled();
    expect(prisma.approval.deleteMany).toHaveBeenCalled();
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

  describe("waiting without polling", () => {
    /** A sleep that only ends when it is woken: proves nothing waits on a timer. */
    const sleeps: number[] = [];
    beforeEach(() => {
      sleeps.length = 0;
      service.sleep = (ms, signal) => {
        sleeps.push(ms);
        return new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      };
    });

    it("releases the waiting call as soon as the user decides in the browser", async () => {
      let status = "PENDING";
      prisma.approval.findUnique.mockImplementation((() =>
        Promise.resolve(row({ status }))) as never);
      prisma.approval.findFirst.mockResolvedValue(row() as never);
      prisma.approval.updateMany.mockImplementation((() => {
        status = "APPROVED";
        return Promise.resolve({ count: 1 });
      }) as never);

      const waiting = service.waitForDecision(APPROVAL, 25_000);
      await new Promise((r) => setImmediate(r));
      expect(sleeps).toEqual([5_000]);
      await service.decide("sub-1", APPROVAL, "APPROVED");

      await expect(waiting).resolves.toMatchObject({ status: "APPROVED" });
      expect(prisma.approval.findUnique).toHaveBeenCalledTimes(2);
    });

    it("releases it on a phone decision and on a disconnect too", async () => {
      const token = "t".repeat(43);
      const hash = createHash("sha256").update(token).digest("hex");
      let status = "PENDING";
      prisma.approval.findUnique.mockImplementation((() =>
        Promise.resolve(row({ status, denyTokenHash: hash }))) as never);
      prisma.approval.updateMany.mockImplementation((() => {
        status = "DENIED";
        return Promise.resolve({ count: 1 });
      }) as never);
      const phone = service.waitForDecision(APPROVAL, 25_000);
      await new Promise((r) => setImmediate(r));
      await service.decideByToken(APPROVAL, "DENIED", token);
      await expect(phone).resolves.toMatchObject({ status: "DENIED" });

      status = "PENDING";
      prisma.approval.updateMany.mockImplementation((() => {
        status = "CANCELLED";
        return Promise.resolve({ count: 1 });
      }) as never);
      const disconnect = service.waitForDecision(APPROVAL, 25_000);
      await new Promise((r) => setImmediate(r));
      await service.cancelFor("sub-1", CLAUDE);
      await expect(disconnect).resolves.toMatchObject({ status: "CANCELLED" });
    });

    it("still answers from the database: a wake-up without a decision keeps waiting", async () => {
      prisma.approval.findUnique.mockResolvedValue(row() as never);
      // Another approval of the user was cancelled: every waiter is woken.
      prisma.approval.updateMany.mockResolvedValue({ count: 1 });
      const controller = new AbortController();
      const waiting = service.waitForDecision(
        APPROVAL,
        25_000,
        controller.signal,
      );
      await new Promise((r) => setImmediate(r));
      await service.cancelFor("sub-1", "https://other.test/meta");
      await new Promise((r) => setImmediate(r));
      expect(prisma.approval.findUnique).toHaveBeenCalledTimes(2);
      expect(sleeps).toEqual([5_000, 5_000]);

      controller.abort();
      await expect(waiting).resolves.toMatchObject({ status: "PENDING" });
    });

    it("falls back to a slow poll for a decision another process made, until the deadline", async () => {
      let clock = NOW.getTime();
      service.now = () => new Date(clock);
      service.sleep = async (ms) => {
        sleeps.push(ms);
        clock += ms;
      };
      prisma.approval.findUnique.mockResolvedValue(row() as never);
      await expect(
        service.waitForDecision(APPROVAL, 12_000),
      ).resolves.toMatchObject({ status: "PENDING" });
      expect(sleeps).toEqual([5_000, 5_000, 2_000]);
    });
  });
});
