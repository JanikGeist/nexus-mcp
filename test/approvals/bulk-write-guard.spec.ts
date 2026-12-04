import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { ApiTool } from "../../src/tools/openapi-tools";
import type { ToolRegistry } from "../../src/tools/tool-registry";
import type { ActivityService } from "../../src/connections/activity.service";
import {
  ApprovalService,
  BULK_WRITE_LIMIT,
  BULK_WRITE_WINDOW_MS,
  TooManyPendingError,
} from "../../src/approvals/approval.service";
import { BulkWriteGuard } from "../../src/approvals/bulk-write-guard";
import { DECISION_WAIT_MS } from "../../src/approvals/approval-flow";

const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
const auth = { token: "t", clientId: CLAUDE, scopes: [] } as AuthInfo;
const NOW = new Date("2026-12-04T10:00:00Z");
const tool = (name: string, method = "POST", sensitive = false) =>
  ({ name, method, sensitive }) as unknown as ApiTool;
const complete = tool("todos.complete");
const tools = [
  complete,
  tool("todos.update", "PATCH"),
  tool("todos.list", "GET"),
  tool("todos.delete", "DELETE", true),
];
const plain = { urlElicitation: false, retried: false };
const approval = (status: string) => ({ id: "b-1", status, args: {} }) as never;
const ten = Array.from({ length: BULK_WRITE_LIMIT }, () => "todos.complete");
const text = (gate: unknown) =>
  (gate as { result: { content: Array<{ text: string }> } }).result.content[0]!
    .text;

describe("BulkWriteGuard", () => {
  let approvals: DeepMockProxy<ApprovalService>;
  let activity: DeepMockProxy<ActivityService>;
  let guard: BulkWriteGuard;

  beforeEach(() => {
    approvals = mockDeep<ApprovalService>();
    activity = mockDeep<ActivityService>();
    const registry = mockDeep<ToolRegistry>();
    registry.tools.mockReturnValue(tools);
    approvals.now.mockReturnValue(NOW);
    approvals.pageUrl.mockReturnValue("https://nexus.test/ai/approvals/b-1");
    approvals.lastBulkUnlock.mockResolvedValue(null);
    approvals.findLiveBulk.mockResolvedValue(null);
    guard = new BulkWriteGuard(
      approvals as unknown as ApprovalService,
      activity as unknown as ActivityService,
      registry as unknown as ToolRegistry,
    );
  });

  it("lets reads and sensitive tools pass without counting anything", async () => {
    expect(await guard.gate("u", auth, tools[2]!, plain)).toBeUndefined();
    expect(await guard.gate("u", auth, tools[3]!, plain)).toBeUndefined();
    expect(activity.recentTools).not.toHaveBeenCalled();
  });

  it("counts only the non-sensitive write tools of this client in the last window", async () => {
    activity.recentTools.mockResolvedValue(ten.slice(1));
    expect(await guard.gate("u", auth, complete, plain)).toBeUndefined();
    const [userId, clientId, since, names] =
      activity.recentTools.mock.calls[0]!;
    expect([userId, clientId]).toEqual(["u", CLAUDE]);
    expect(since).toEqual(new Date(NOW.getTime() - BULK_WRITE_WINDOW_MS));
    expect(names).toEqual(["todos.complete", "todos.update"]);
    expect(approvals.createBulk).not.toHaveBeenCalled();
  });

  it("asks for the user's approval when the limit is reached, and waits for the decision", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.createBulk.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
    const gate = await guard.gate("u", auth, complete, plain);
    expect(approvals.createBulk).toHaveBeenCalledWith("u", CLAUDE, ten);
    expect(approvals.waitForDecision).toHaveBeenCalledWith(
      "b-1",
      DECISION_WAIT_MS,
      undefined,
    );
    expect(gate).toMatchObject({ kind: "result", outcome: "APPROVAL_NEEDED" });
    expect(text(gate)).toContain("https://nexus.test/ai/approvals/b-1");
  });

  it("counts from the last approved window, not from before it", async () => {
    const unlocked = new Date(NOW.getTime() - 30_000);
    approvals.lastBulkUnlock.mockResolvedValue(unlocked);
    activity.recentTools.mockResolvedValue([]);
    expect(await guard.gate("u", auth, complete, plain)).toBeUndefined();
    expect(activity.recentTools.mock.calls[0]![2]).toEqual(unlocked);
  });

  it("sends a client with URL elicitation to the page", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.createBulk.mockResolvedValue(approval("PENDING"));
    const gate = await guard.gate("u", auth, complete, {
      urlElicitation: true,
      retried: false,
    });
    expect(gate).toMatchObject({
      kind: "elicit",
      url: "https://nexus.test/ai/approvals/b-1",
    });
    expect(approvals.waitForDecision).not.toHaveBeenCalled();
  });

  it("claims an approved approval and lets the call run as the client sent it", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.findLiveBulk.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({});
    expect(await guard.gate("u", auth, complete, plain)).toEqual({
      kind: "proceed",
    });
    expect(approvals.claim).toHaveBeenCalledWith("b-1", undefined);
    expect(approvals.createBulk).not.toHaveBeenCalled();
  });

  it("reuses a waiting approval instead of creating a second one", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.findLiveBulk.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({});
    expect(await guard.gate("u", auth, complete, plain)).toEqual({
      kind: "proceed",
    });
    expect(approvals.createBulk).not.toHaveBeenCalled();
  });

  it("refuses when the user denied it, and when it expired", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.createBulk.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("DENIED"));
    expect(text(await guard.gate("u", auth, complete, plain))).toContain(
      "denied",
    );
    approvals.waitForDecision.mockResolvedValue(approval("EXPIRED"));
    expect(text(await guard.gate("u", auth, complete, plain))).toContain(
      "expired",
    );
  });

  it("answers the client's retry after the page from the latest approval", async () => {
    activity.recentTools.mockResolvedValue(ten);
    const retried = { urlElicitation: true, retried: true };
    approvals.findLatestBulk.mockResolvedValue(approval("DENIED"));
    expect(text(await guard.gate("u", auth, complete, retried))).toContain(
      "denied",
    );
    approvals.findLatestBulk.mockResolvedValue(approval("APPROVED"));
    approvals.findLiveBulk.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({});
    expect(await guard.gate("u", auth, complete, retried)).toEqual({
      kind: "proceed",
    });
  });

  it("refuses when the approval was claimed by someone else in the meantime", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.findLiveBulk.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue(undefined);
    expect(await guard.gate("u", auth, complete, plain)).toMatchObject({
      kind: "result",
      outcome: "DENIED",
    });
  });

  it("refuses with the reason when too many approvals are already waiting", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.createBulk.mockRejectedValue(new TooManyPendingError());
    expect(await guard.gate("u", auth, complete, plain)).toMatchObject({
      kind: "result",
      outcome: "APPROVAL_NEEDED",
    });
  });

  it("does not let a used approval waive the guard, whatever the client says about retrying", async () => {
    activity.recentTools.mockResolvedValue(ten);
    // The newest approval is long used; the window it opened has passed.
    approvals.findLatestBulk.mockResolvedValue(approval("USED"));
    approvals.createBulk.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
    const gate = await guard.gate("u", auth, complete, {
      urlElicitation: false,
      retried: true,
    });
    expect(gate).toMatchObject({ kind: "result", outcome: "APPROVAL_NEEDED" });
    expect(approvals.createBulk).toHaveBeenCalledTimes(1);
  });

  it("lets a call whose claim was lost to a parallel call through while the window is open", async () => {
    activity.recentTools.mockResolvedValue(ten);
    approvals.findLiveBulk.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue(undefined);
    approvals.lastBulkUnlock
      .mockResolvedValueOnce(null) // the count
      .mockResolvedValueOnce(NOW); // after the lost claim: the other call used it
    expect(await guard.gate("u", auth, complete, plain)).toEqual({
      kind: "proceed",
    });
  });

  it("admits exactly the limit from a parallel batch the activity log hasn't seen yet, and asks once for the rest", async () => {
    // Nothing is logged yet (the log is written after a call finishes).
    activity.recentTools.mockResolvedValue([]);
    let created = false;
    approvals.findLiveBulk.mockImplementation(async () =>
      created ? approval("PENDING") : null,
    );
    approvals.createBulk.mockImplementation(async () => {
      created = true;
      return approval("PENDING");
    });
    approvals.waitForDecision.mockResolvedValue(approval("PENDING"));

    const results = await Promise.all(
      Array.from({ length: 15 }, () => guard.gate("u", auth, complete, plain)),
    );

    expect(results.filter((r) => r === undefined)).toHaveLength(
      BULK_WRITE_LIMIT,
    );
    expect(
      results.filter(
        (r) => r?.kind === "result" && r.outcome === "APPROVAL_NEEDED",
      ),
    ).toHaveLength(15 - BULK_WRITE_LIMIT);
    expect(approvals.createBulk).toHaveBeenCalledTimes(1);
    // The approval lists the tools it counted.
    expect(approvals.createBulk.mock.calls[0]![2]).toEqual(ten);
  });

  it("counts per client, so another client's writes don't count", async () => {
    activity.recentTools.mockResolvedValue([]);
    const other = {
      ...auth,
      clientId: "https://other.test/client",
    } as AuthInfo;
    for (let i = 0; i < BULK_WRITE_LIMIT; i++) {
      expect(await guard.gate("u", auth, complete, plain)).toBeUndefined();
    }
    expect(await guard.gate("u", other, complete, plain)).toBeUndefined();
  });

  it("starts a new count after the user let the client carry on", async () => {
    activity.recentTools.mockResolvedValue([]);
    for (let i = 0; i < BULK_WRITE_LIMIT; i++) {
      await guard.gate("u", auth, complete, plain);
    }
    approvals.createBulk.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
    expect(await guard.gate("u", auth, complete, plain)).toMatchObject({
      kind: "result",
    });
    // The user approved a moment later: the admitted writes before it don't count.
    approvals.now.mockReturnValue(new Date(NOW.getTime() + 1000));
    approvals.lastBulkUnlock.mockResolvedValue(new Date(NOW.getTime() + 500));
    expect(await guard.gate("u", auth, complete, plain)).toBeUndefined();
  });
});
