import { loadGateConfig } from "../../src/gate/gate-config";
import {
  APPROVAL_PASS_WINDOW_MS,
  GateApprovals,
  consumeStatement,
} from "../../src/gate/gate-approvals";

const NOW = new Date("2026-10-11T10:00:00.000Z");
const HASH = "a".repeat(64);

describe("consumeStatement", () => {
  const statement = consumeStatement("sub-1", HASH, NOW);
  const sql = statement.sql.replace(/\s+/g, " ").trim();

  it("passes only a claimed approval of this user for this request, once, within the window", () => {
    expect(sql).toBe(
      "UPDATE approvals SET gate_consumed_at = ? " +
        "WHERE user_id = ? AND request_hash = ? " +
        "AND status = 'USED' AND used_at >= ? " +
        "AND gate_consumed_at IS NULL " +
        "ORDER BY used_at LIMIT 1",
    );
    expect(statement.values).toEqual([
      NOW,
      "sub-1",
      HASH,
      new Date(NOW.getTime() - APPROVAL_PASS_WINDOW_MS),
    ]);
  });

  it("uses a one-minute window", () => {
    expect(APPROVAL_PASS_WINDOW_MS).toBe(60_000);
  });
});

describe("GateApprovals", () => {
  const make = () => {
    const approvals = new GateApprovals(loadGateConfig());
    approvals.now = () => NOW;
    const db = {
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(),
      $disconnect: jest.fn(),
    };
    approvals.db = db as unknown as GateApprovals["db"];
    return { approvals, db };
  };

  it("lets the request through when one approval was marked", async () => {
    const { approvals, db } = make();
    db.$executeRaw.mockResolvedValue(1);
    await expect(approvals.consume("sub-1", HASH)).resolves.toBe(true);
    expect(db.$executeRaw).toHaveBeenCalledWith(
      consumeStatement("sub-1", HASH, NOW),
    );
  });

  it("refuses when no approval was marked", async () => {
    const { approvals, db } = make();
    db.$executeRaw.mockResolvedValue(0);
    await expect(approvals.consume("sub-1", HASH)).resolves.toBe(false);
  });

  it("reports whether the approvals can be read", async () => {
    const { approvals, db } = make();
    db.$queryRaw.mockResolvedValueOnce([]);
    await expect(approvals.check()).resolves.toBe(true);
    db.$queryRaw.mockRejectedValueOnce(new Error("Access denied"));
    await expect(approvals.check()).resolves.toBe(false);
  });
});
