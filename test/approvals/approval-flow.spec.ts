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
} from "../../src/approvals/approval-flow";

const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
const TODO = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const auth = {
  token: "t",
  clientId: CLAUDE,
  scopes: ["nexus:read"],
} as AuthInfo;
const tool = {
  name: "todos.delete",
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
      "Buy milk",
    );
    expect(gate).toEqual({
      kind: "elicit",
      url: "https://nexus.test/ai/approvals/a-1",
      message: expect.stringContaining("todos.delete"),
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

  it("tells the retry after a denial that it was denied, without asking again", async () => {
    approvals.findLive.mockResolvedValue(null);
    approvals.takeOutcome.mockResolvedValue(approval("DENIED"));
    const gate = await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(gate).toMatchObject({ kind: "result", outcome: "DENIED" });
    expect(text(gate)).toMatch(/denied this action/);
    expect(approvals.takeOutcome).toHaveBeenCalledWith("sub-1", CLAUDE, tool, {
      id: TODO,
    });
    expect(approvals.create).not.toHaveBeenCalled();
  });

  it("marks a refusal it answered during the wait as told", async () => {
    approvals.findLive.mockResolvedValue(approval("PENDING"));
    approvals.waitForDecision.mockResolvedValue(approval("DENIED"));
    await flow.gate("sub-1", auth, tool, { id: TODO }, plain);
    expect(approvals.markReported).toHaveBeenCalledWith("a-1");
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
