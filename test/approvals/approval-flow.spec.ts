import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { ApiTool } from "../../src/tools/openapi-tools";
import type { ApiToolRunner } from "../../src/tools/api-tool-runner";
import {
  ApprovalService,
  TooManyPendingError,
} from "../../src/approvals/approval.service";
import {
  ApprovalFlow,
  DECISION_WAIT_MS,
  RETRY_WAIT_MS,
  consequenceText,
} from "../../src/approvals/approval-flow";

const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
const TODO = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const auth = {
  token: "t",
  clientId: CLAUDE,
  scopes: ["nexus:read"],
} as AuthInfo;
const tool = {
  name: "todos_delete",
  sensitive: true,
  preview: { path: "/api/todos/{id}", title: "title", details: [] },
} as unknown as ApiTool;
const approval = (status: string) =>
  ({ id: "a-1", status, args: { id: TODO } }) as never;
const text = (gate: unknown) =>
  (gate as { result: { content: Array<{ text: string }> } }).result.content[0]!
    .text;

describe("ApprovalFlow", () => {
  let approvals: DeepMockProxy<ApprovalService>;
  let runner: DeepMockProxy<ApiToolRunner>;
  let flow: ApprovalFlow;
  const plain = { urlElicitation: false, retried: false };

  beforeEach(() => {
    approvals = mockDeep<ApprovalService>();
    runner = mockDeep<ApiToolRunner>();
    approvals.pageUrl.mockReturnValue("https://nexus.test/ai/approvals/a-1");
    flow = new ApprovalFlow(
      approvals as unknown as ApprovalService,
      runner as unknown as ApiToolRunner,
    );
  });

  it("runs an approved call once, from the stored arguments", async () => {
    approvals.findLive.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({ id: TODO });
    await expect(
      flow.gate("sub-1", auth, tool, { id: TODO }, plain),
    ).resolves.toEqual({ kind: "run", args: { id: TODO } });
    expect(approvals.create).not.toHaveBeenCalled();
  });

  it("records the fingerprint of the request the stored arguments make", async () => {
    approvals.findLive.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({ id: TODO });
    runner.fingerprint.mockReturnValue("f".repeat(64));
    await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    // From the approval's stored arguments, not from the new request.
    expect(runner.fingerprint).toHaveBeenCalledWith(tool, { id: TODO });
    expect(approvals.claim).toHaveBeenCalledWith("a-1", "f".repeat(64));
  });

  it("still claims, with no fingerprint, when the stored arguments make no valid request", async () => {
    approvals.findLive.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({ id: TODO });
    runner.fingerprint.mockReturnValue(undefined);
    await expect(
      flow.gate("sub-1", auth, tool, { id: TODO }, plain),
    ).resolves.toEqual({ kind: "run", args: { id: TODO } });
    // The runner then refuses the arguments; the gate could match nothing.
    expect(approvals.claim).toHaveBeenCalledWith("a-1", undefined);
  });

  it.each([
    [
      "the gate let it through",
      new Date(),
      "This action was already carried out after the user approved it. Nothing more was done.",
    ],
    [
      "the gate never let it through",
      null,
      "The approved action did not go through, so nothing was done. Ask the user to approve it again, then call this tool again.",
    ],
  ])(
    "answers a retry of a used approval when %s",
    async (_case, gateConsumedAt, expected) => {
      approvals.findLatest.mockResolvedValue({
        id: "a-1",
        status: "USED",
        args: { id: TODO },
        gateConsumedAt,
      } as never);
      const gate = await flow.gate(
        "sub-1",
        auth,
        tool,
        { id: TODO },
        {
          urlElicitation: false,
          retried: true,
        },
      );
      expect(text(gate)).toBe(expected);
      expect(approvals.claim).not.toHaveBeenCalled();
    },
  );

  it("refuses when someone else claimed it first", async () => {
    approvals.findLive.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue(undefined);
    const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(gate).toMatchObject({ kind: "result", outcome: "DENIED" });
    expect(text(gate)).toMatch(/already used or has expired/);
  });

  it("creates an approval with the item's real title and sends a URL-capable client to the page", async () => {
    approvals.findLive.mockResolvedValue(null);
    runner.readItem.mockResolvedValue({ title: "Buy milk" });
    approvals.create.mockResolvedValue(approval("PENDING"));
    const gate = await flow.gate(
      "sub-1",
      auth,
      tool,
      { id: TODO },
      {
        urlElicitation: true,
        retried: false,
      },
    );
    expect(runner.readItem).toHaveBeenCalledWith(`/api/todos/${TODO}`, auth);
    expect(approvals.create).toHaveBeenCalledWith(
      "sub-1",
      CLAUDE,
      tool,
      { id: TODO },
      ["Buy milk"],
    );
    expect(gate).toEqual({
      kind: "elicit",
      url: "https://nexus.test/ai/approvals/a-1",
      message: expect.stringContaining("todos_delete"),
    });
    expect(approvals.waitForDecision).not.toHaveBeenCalled();
  });

  it("waits for the decision on other clients and runs once approved", async () => {
    approvals.findLive.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("APPROVED"));
    approvals.claim.mockResolvedValue({ id: TODO });
    const signal = new AbortController().signal;
    await expect(
      flow.gate("sub-1", auth, tool, { id: TODO }, { ...plain, signal }),
    ).resolves.toEqual({ kind: "run", args: { id: TODO } });
    expect(approvals.waitForDecision).toHaveBeenCalledWith(
      "a-1",
      DECISION_WAIT_MS,
      signal,
    );
  });

  it("only takes a short look after the client's own page visit", async () => {
    approvals.findLive.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
    await flow.gate(
      "sub-1",
      auth,
      tool,
      { id: TODO },
      {
        urlElicitation: true,
        retried: true,
      },
    );
    expect(approvals.waitForDecision).toHaveBeenCalledWith(
      "a-1",
      RETRY_WAIT_MS,
      undefined,
    );
  });

  it.each([
    [
      "still waiting",
      "PENDING",
      "APPROVAL_NEEDED",
      /approve this action at https:\/\/nexus\.test\/ai\/approvals\/a-1/,
    ],
    ["denied", "DENIED", "DENIED", /denied this action/],
    ["expired", "EXPIRED", "DENIED", /expired or was cancelled/],
    ["cancelled", "CANCELLED", "DENIED", /expired or was cancelled/],
  ])("answers %s without running", async (_label, status, outcome, message) => {
    approvals.findLive.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval(status));
    const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(gate).toMatchObject({ kind: "result", outcome });
    expect(text(gate)).toMatch(message);
    expect(approvals.claim).not.toHaveBeenCalled();
  });

  describe("the retry after the approval page", () => {
    const retry = { urlElicitation: true, retried: true };

    it("hears that the user denied it, without a new approval", async () => {
      approvals.findLatest.mockResolvedValue(approval("DENIED"));
      const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, retry);
      expect(gate).toMatchObject({ kind: "result", outcome: "DENIED" });
      expect(text(gate)).toMatch(/denied this action/);
      expect(approvals.findLatest).toHaveBeenCalledWith("sub-1", CLAUDE, tool, {
        id: TODO,
      });
      expect(approvals.create).not.toHaveBeenCalled();
    });

    it("hears that it expired", async () => {
      approvals.findLatest.mockResolvedValue(approval("EXPIRED"));
      const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, retry);
      expect(text(gate)).toMatch(/expired or was cancelled/);
      expect(approvals.create).not.toHaveBeenCalled();
    });

    it("runs once it was approved", async () => {
      approvals.findLatest.mockResolvedValue(approval("APPROVED"));
      approvals.claim.mockResolvedValue({ id: TODO });
      await expect(
        flow.gate("sub-1", auth, tool, { id: TODO }, retry),
      ).resolves.toEqual({ kind: "run", args: { id: TODO } });
    });
  });

  it("asks the user anew when they request it again after a denial", async () => {
    approvals.findLatest.mockResolvedValue(approval("DENIED"));
    approvals.findLive.mockResolvedValue(null);
    runner.readItem.mockResolvedValue({ title: "Buy milk" });
    approvals.create.mockResolvedValue(approval("PENDING"));
    const gate = await flow.gate(
      "sub-1",
      auth,
      tool,
      { id: TODO },
      {
        urlElicitation: true,
        retried: false,
      },
    );
    expect(gate).toMatchObject({ kind: "elicit" });
    expect(approvals.findLatest).not.toHaveBeenCalled();
    expect(approvals.create).toHaveBeenCalled();
  });

  describe("a consequence", () => {
    const consequence = {
      path: "/api/meals/recipes/{id}/plan-usage",
      count: "entries",
      text: "{count} meal plan entries become one-off items",
    };
    const recipeDelete = {
      name: "meals_recipe_delete",
      sensitive: true,
      preview: {
        path: "/api/meals/recipes/{id}",
        title: "title",
        details: [],
        consequence,
      },
    } as unknown as ApiTool;

    it("is read with the user's token and told in the notification", async () => {
      approvals.findLive.mockResolvedValue(null);
      runner.readItem
        .mockResolvedValueOnce({ title: "Pancakes" })
        .mockResolvedValueOnce({ entries: 3 });
      approvals.create.mockResolvedValue(approval("PENDING"));
      approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
      await flow.gate("sub-1", auth, recipeDelete, { id: TODO }, plain);
      expect(runner.readItem).toHaveBeenCalledWith(
        `/api/meals/recipes/${TODO}/plan-usage`,
        auth,
      );
      expect(approvals.create).toHaveBeenCalledWith(
        "sub-1",
        CLAUDE,
        recipeDelete,
        { id: TODO },
        ["Pancakes"],
        "3 meal plan entries become one-off items",
      );
    });

    it.each([
      [0, undefined],
      [undefined, undefined],
      ["3", undefined],
      [2, "2 meal plan entries become one-off items"],
    ])("turns a count of %j into %j", (count, text) => {
      expect(consequenceText(consequence, count)).toBe(text);
    });
  });

  describe("a batch", () => {
    const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const batch = {
      name: "todos_delete_many",
      sensitive: true,
      preview: {
        path: "/api/todos/{ids}",
        title: "title",
        details: [],
        list: "ids",
      },
    } as unknown as ApiTool;

    it("reads every item and asks once with all their titles", async () => {
      approvals.findLive.mockResolvedValue(null);
      runner.readItem
        .mockResolvedValueOnce({ title: "Buy milk" })
        .mockResolvedValueOnce({ title: "Call mum" });
      approvals.create.mockResolvedValue(approval("PENDING"));
      approvals.waitForDecision.mockResolvedValue(approval("PENDING"));
      await flow.gate("sub-1", auth, batch, { ids: [A, B] }, plain);
      expect(runner.readItem).toHaveBeenCalledWith(`/api/todos/${A}`, auth);
      expect(runner.readItem).toHaveBeenCalledWith(`/api/todos/${B}`, auth);
      expect(approvals.create).toHaveBeenCalledWith(
        "sub-1",
        CLAUDE,
        batch,
        { ids: [A, B] },
        ["Buy milk", "Call mum"],
      );
    });

    it("asks nothing and names the ids that don't exist", async () => {
      approvals.findLive.mockResolvedValue(null);
      runner.readItem
        .mockResolvedValueOnce({ title: "Buy milk" })
        .mockResolvedValueOnce(null);
      const gate = await flow.gate(
        "sub-1",
        auth,
        batch,
        { ids: [A, B] },
        plain,
      );
      expect(gate).toMatchObject({ kind: "result", outcome: "API_ERROR" });
      expect(text(gate)).toMatch(
        new RegExp(`don't exist \\(anymore\\): ${B}\\.`),
      );
      expect(text(gate)).not.toContain(A);
      expect(approvals.create).not.toHaveBeenCalled();
    });
  });

  it("asks nothing when the item is already gone", async () => {
    approvals.findLive.mockResolvedValue(null);
    runner.readItem.mockResolvedValue(null);
    const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(gate).toMatchObject({ kind: "result", outcome: "API_ERROR" });
    expect(text(gate)).toMatch(/doesn't exist/);
    expect(approvals.create).not.toHaveBeenCalled();
  });

  it("says so when too many approvals are waiting", async () => {
    approvals.findLive.mockResolvedValue(null);
    approvals.create.mockRejectedValue(new TooManyPendingError());
    const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(gate).toMatchObject({ kind: "result", outcome: "APPROVAL_NEEDED" });
    expect(text(gate)).toMatch(/already 5 actions waiting/);
  });
});
