import { createHash, randomUUID } from "node:crypto";
import { createEnvelope, EVENTS_EXCHANGE } from "@nexusofconstructs/messaging";
import { RISK_NOTICE } from "../../src/connections/risk-notice";
import { USER_DELETED } from "../../src/users/user-cleanup.consumer";
import {
  ALICE,
  BOB,
  eventually,
  startApp,
  type IntegrationApp,
} from "./harness";

describe("messaging (real RabbitMQ)", () => {
  let it_: IntegrationApp;

  /** A connected client with an override, an approval, activity, a notice accepted. */
  async function connect(userId: string): Promise<void> {
    const clientId = `https://ai.example/${randomUUID()}`;
    await it_.prisma.connection.create({
      data: {
        userId,
        clientId,
        status: "ACTIVE",
        scopeOverrides: { create: { scope: "todos:write" } },
      },
    });
    await it_.prisma.approval.create({
      data: {
        userId,
        clientId,
        tool: "todos_delete",
        argsHash: createHash("sha256").update(randomUUID()).digest("hex"),
        args: {},
        previewPath: "/api/todos/x",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await it_.prisma.activityLog.create({
      data: { userId, clientId, tool: "todos_list", outcome: "ok" },
    });
    await it_.prisma.riskAcknowledgment.create({
      data: { userId, version: RISK_NOTICE.version },
    });
    await it_.prisma.userState.create({ data: { userId } });
  }

  const owned = (userId: string) =>
    Promise.all([
      it_.prisma.connection.count({ where: { userId } }),
      it_.prisma.approval.count({ where: { userId } }),
      it_.prisma.activityLog.count({ where: { userId } }),
      it_.prisma.riskAcknowledgment.count({ where: { userId } }),
      it_.prisma.userState.count({ where: { userId } }),
    ]);

  beforeAll(async () => {
    it_ = await startApp();
  });

  afterAll(async () => {
    await it_.close();
  }, 30_000);

  it("removes everything of a user nexus-user deleted, and nobody else's", async () => {
    await connect(ALICE);
    await connect(BOB);

    await it_.broker.publishAs(
      "user",
      EVENTS_EXCHANGE,
      USER_DELETED,
      createEnvelope(USER_DELETED, { userId: ALICE }, "nexus-user"),
    );

    await eventually(async () => {
      expect(await owned(ALICE)).toEqual([0, 0, 0, 0, 0]);
    });
    expect(await owned(BOB)).toEqual([1, 1, 1, 1, 1]);
    expect(await it_.prisma.scopeOverride.count()).toBe(1);
  });

  it("parks a malformed user.user.deleted in its dead-letter queue", async () => {
    await it_.broker.publishAs(
      "user",
      EVENTS_EXCHANGE,
      USER_DELETED,
      createEnvelope(USER_DELETED, {}, "nexus-user"),
    );
    await eventually(async () => {
      expect(await it_.broker.messageCount("mcp.user-cleanup.dlq")).toBe(1);
    });
  });
});
