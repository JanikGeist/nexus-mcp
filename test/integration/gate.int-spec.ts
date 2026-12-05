import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { GateApprovals } from "../../src/gate/gate-approvals";
import type { GateConfig } from "../../src/gate/gate-config";
import { ALICE, BOB, startApp, type IntegrationApp } from "./harness";

/**
 * The mcp-gate with exactly the MySQL rights nexus-infra gives it
 * (scripts/mysql-mcp-gate.sh, TKT-130): read six columns of approvals, update
 * only gate_consumed_at. It lets one approved request through once, and its
 * user can change nothing else, even if the gate were compromised.
 */
describe("mcp-gate's database user (real MySQL)", () => {
  let it_: IntegrationApp;
  let root: PrismaClient;
  let gate: GateApprovals;
  let gateDb: PrismaClient;

  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");

  /** An approval nexus-mcp just used for `requestHash`. */
  async function used(userId: string, requestHash: string): Promise<string> {
    const row = await it_.prisma.approval.create({
      data: {
        userId,
        clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
        tool: "todos_delete",
        argsHash: sha256(randomUUID()),
        args: {},
        previewPath: "/api/todos/x",
        status: "USED",
        expiresAt: new Date(Date.now() + 60_000),
        decidedAt: new Date(),
        usedAt: new Date(),
        requestHash,
      },
    });
    return row.id;
  }

  beforeAll(async () => {
    it_ = await startApp();
    // The test database and its server, as root (NEXUS_IT_MYSQL_URL is set by
    // @nexusofconstructs/testing's global setup).
    const database = new URL(it_.databaseUrl).pathname.slice(1);
    root = new PrismaClient({
      datasourceUrl: `${process.env["NEXUS_IT_MYSQL_URL"]}/${database}`,
    });
    const user = `gate_${database.slice(-12)}`;
    await root.$executeRawUnsafe(
      `CREATE USER '${user}'@'%' IDENTIFIED BY 'test'`,
    );
    await root.$executeRawUnsafe(
      `GRANT SELECT (id, user_id, status, request_hash, used_at, gate_consumed_at) ON \`${database}\`.\`approvals\` TO '${user}'@'%'`,
    );
    await root.$executeRawUnsafe(
      `GRANT UPDATE (gate_consumed_at) ON \`${database}\`.\`approvals\` TO '${user}'@'%'`,
    );
    const url = new URL(it_.databaseUrl);
    url.username = user;
    url.password = "test";
    gate = new GateApprovals({ databaseUrl: url.toString() } as GateConfig);
    gateDb = new PrismaClient({ datasourceUrl: url.toString() });
  });

  afterAll(async () => {
    await gate.onModuleDestroy();
    await gateDb.$disconnect();
    await root.$disconnect();
    await it_.close();
  }, 30_000);

  it("can read what it needs (its /health)", async () => {
    await expect(gate.check()).resolves.toBe(true);
  });

  it("lets an approved request through once, for its user only", async () => {
    const hash = sha256(randomUUID());
    const id = await used(ALICE, hash);
    await expect(gate.consume(BOB, hash)).resolves.toBe(false);
    await expect(gate.consume(ALICE, sha256("another request"))).resolves.toBe(
      false,
    );
    await expect(gate.consume(ALICE, hash)).resolves.toBe(true);
    await expect(gate.consume(ALICE, hash)).resolves.toBe(false);
    const row = await it_.prisma.approval.findUniqueOrThrow({ where: { id } });
    expect(row.gateConsumedAt).not.toBeNull();
  });

  it("cannot change anything but gate_consumed_at", async () => {
    const hash = sha256(randomUUID());
    const id = await used(ALICE, hash);
    for (const statement of [
      `UPDATE approvals SET status = 'APPROVED' WHERE id = '${id}'`,
      `UPDATE approvals SET request_hash = '${"0".repeat(64)}' WHERE id = '${id}'`,
      `DELETE FROM approvals WHERE id = '${id}'`,
      `INSERT INTO approvals (id) VALUES ('${randomUUID()}')`,
    ]) {
      await expect(gateDb.$executeRawUnsafe(statement)).rejects.toThrow(
        /command denied/i,
      );
    }
  });

  it("cannot read the arguments or tokens of an approval, or any other table", async () => {
    for (const statement of [
      "SELECT args FROM approvals",
      "SELECT approve_token_hash FROM approvals",
      "SELECT * FROM connections",
      "SELECT * FROM activity_logs",
    ]) {
      await expect(gateDb.$queryRawUnsafe(statement)).rejects.toThrow(
        /command denied/i,
      );
    }
  });
});
