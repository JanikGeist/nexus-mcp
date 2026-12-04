import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALICE, startApp, type IntegrationApp } from "./harness";

const FILE = readFileSync(
  join(
    __dirname,
    "../../prisma/migrations/20261204120000_tool_names_underscore/migration.sql",
  ),
  "utf8",
);

/** The statements that run: every line that is not a comment. */
const FORWARD = FILE.split("\n")
  .filter((line) => !line.startsWith("--"))
  .join("\n")
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);

/** The rollback snippet from the migration's comment, as written for the operator. */
const ROLLBACK = FILE.slice(FILE.indexOf("-- Rollback"))
  .split("\n")
  .filter((line) => line.startsWith("--"))
  .map((line) => line.replace(/^--\s?/, ""))
  .join("\n")
  .split(";")
  .map((s) => s.slice(Math.max(s.indexOf("UPDATE"), 0)).trim())
  .filter((s) => s.startsWith("UPDATE"));

describe("tool names migration (real MySQL)", () => {
  let it_: IntegrationApp;
  const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

  const tools = async () => ({
    logs: (await it_.prisma.activityLog.findMany({ orderBy: { id: "asc" } }))
      .map((r) => r.tool)
      .sort(),
    approvals: (await it_.prisma.approval.findMany()).map((r) => r.tool).sort(),
  });

  beforeAll(async () => {
    it_ = await startApp();
    const names = [
      "todos.list",
      "todos.clear_description",
      "meals.recipe_replace_content",
      "nexus.whoami",
      "_bulk_write",
    ];
    for (const tool of names) {
      await it_.prisma.activityLog.create({
        data: { userId: ALICE, clientId: CLIENT, tool, outcome: "OK" },
      });
      const now = new Date();
      await it_.prisma.approval.create({
        data: {
          userId: ALICE,
          clientId: CLIENT,
          tool,
          argsHash: createHash("sha256").update(randomUUID()).digest("hex"),
          args: {},
          previewPath: "",
          status: "PENDING",
          createdAt: now,
          expiresAt: new Date(now.getTime() + 60_000),
        },
      });
    }
  });

  afterAll(async () => {
    await it_.close();
  }, 30_000);

  it("finds both statements and the rollback snippet in the file", () => {
    expect(FORWARD).toHaveLength(2);
    expect(ROLLBACK).toHaveLength(2);
  });

  it("renames stored tools to <source>_<name> and leaves pseudo tools alone, twice over", async () => {
    for (const run of [1, 2]) {
      for (const statement of FORWARD) {
        await it_.prisma.$executeRawUnsafe(statement);
      }
      const expected = [
        "_bulk_write",
        "meals_recipe_replace_content",
        "nexus_whoami",
        "todos_clear_description",
        "todos_list",
      ];
      expect(await tools()).toEqual({ logs: expected, approvals: expected });
      expect(run).toBeGreaterThan(0);
    }
  });

  it("is undone by the rollback snippet", async () => {
    for (const statement of ROLLBACK) {
      await it_.prisma.$executeRawUnsafe(statement);
    }
    const expected = [
      "_bulk_write",
      "meals.recipe_replace_content",
      "nexus.whoami",
      "todos.clear_description",
      "todos.list",
    ];
    expect(await tools()).toEqual({ logs: expected, approvals: expected });
  });
});
