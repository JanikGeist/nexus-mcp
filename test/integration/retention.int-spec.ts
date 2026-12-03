import { createHash, randomUUID } from "node:crypto";
import {
  APPROVAL_RETENTION_MS,
  ApprovalService,
} from "../../src/approvals/approval.service";
import { ALICE, startApp, type IntegrationApp } from "./harness";

/** Finished approvals are deleted 30 days after they ended. */
describe("approval retention (real MySQL)", () => {
  let it_: IntegrationApp;

  /** An approval in `status` whose window ended `agoMs` ago. */
  async function approval(status: string, agoMs: number): Promise<string> {
    const ended = new Date(Date.now() - agoMs);
    const row = await it_.prisma.approval.create({
      data: {
        userId: ALICE,
        clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
        tool: "todos.delete",
        argsHash: createHash("sha256").update(randomUUID()).digest("hex"),
        args: { id: randomUUID() },
        previewPath: "/api/todos/x",
        status,
        createdAt: ended,
        expiresAt: ended,
      },
    });
    return row.id;
  }

  beforeAll(async () => {
    it_ = await startApp();
  });

  afterAll(async () => {
    await it_.close();
  }, 30_000);

  it("deletes approvals that ended more than 30 days ago", async () => {
    const day = 24 * 60 * 60 * 1000;
    const old = APPROVAL_RETENTION_MS + day;
    // A waiting approval whose window closed that long ago ended then too.
    const gone = await Promise.all(
      ["USED", "DENIED", "EXPIRED", "CANCELLED", "PENDING"].map((s) =>
        approval(s, old),
      ),
    );
    const kept = await Promise.all([
      approval("USED", APPROVAL_RETENTION_MS - day),
      approval("DENIED", 0),
      // Expired just now: kept for another 30 days.
      approval("PENDING", 1000),
    ]);

    await it_.app.get(ApprovalService).housekeep();

    const left = await it_.prisma.approval.findMany({
      where: { id: { in: [...gone, ...kept] } },
      select: { id: true, status: true },
    });
    expect(left.map((r) => r.id).sort()).toEqual([...kept].sort());
    expect(left.find((r) => r.id === kept[2])?.status).toBe("EXPIRED");
  });
});
