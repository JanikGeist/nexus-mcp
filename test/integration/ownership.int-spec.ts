import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import request = require("supertest");
import { openApiOperations } from "@nexusofconstructs/testing";
import { RISK_NOTICE } from "../../src/connections/risk-notice";
import { ALICE, BOB, ORIGIN, startApp, type IntegrationApp } from "./harness";

/**
 * The Connected AI page API against Alice's connection, pending approval and
 * activity on a real database, rebuilt before every case. Bob must not see or
 * change any of it (404), and the page API itself refuses what a page on this
 * origin would never send: a change without our Origin, or any bearer token.
 * Her rows must be unchanged afterwards, and no response may reveal them.
 * Every route is listed: a new one without an entry fails "covers every
 * route".
 */
interface World {
  connection: string;
  approval: string;
  /** The one-time token of the phone push's Approve button. */
  approveToken: string;
  clientId: string;
}

type Method = "get" | "post" | "put" | "patch";

interface Case {
  name: string;
  operation: string;
  userId: string;
  call: (w: World) => {
    path: string;
    body?: object;
    headers?: Record<string, string>;
    /** Leave the page's Origin off. */
    noOrigin?: boolean;
  };
  status: number;
}

const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const CASES: Case[] = [
  {
    name: "Bob blocks Alice's AI client",
    operation: "PATCH /connections/{id}",
    userId: BOB,
    call: (w) => ({
      path: `/connections/${w.connection}`,
      body: { status: "BLOCKED" },
    }),
    status: 404,
  },
  {
    name: "Bob changes the permissions of Alice's AI client",
    operation: "PUT /connections/{id}/permissions/{scope}",
    userId: BOB,
    call: (w) => ({
      path: `/connections/${w.connection}/permissions/todos:write`,
      body: { enabled: false },
    }),
    status: 404,
  },
  {
    name: "Bob reads Alice's pending approval",
    operation: "GET /approvals/{id}",
    userId: BOB,
    call: (w) => ({ path: `/approvals/${w.approval}` }),
    status: 404,
  },
  {
    name: "Bob approves Alice's pending approval",
    operation: "PATCH /approvals/{id}",
    userId: BOB,
    call: (w) => ({
      path: `/approvals/${w.approval}`,
      body: { status: "APPROVED" },
    }),
    status: 404,
  },
  {
    name: "anyone approves Alice's approval with a guessed token",
    operation: "POST /approval-actions/{id}/{decision}",
    userId: BOB,
    call: (w) => ({
      path: `/approval-actions/${w.approval}/approve`,
      headers: {
        Authorization: `Bearer ${randomBytes(32).toString("base64url")}`,
      },
    }),
    status: 404,
  },
  {
    name: "anyone approves Alice's approval without a token",
    operation: "POST /approval-actions/{id}/{decision}",
    userId: BOB,
    call: (w) => ({ path: `/approval-actions/${w.approval}/approve` }),
    status: 404,
  },
  {
    name: "the deny token's sibling decision with the approve token",
    operation: "POST /approval-actions/{id}/{decision}",
    userId: BOB,
    call: (w) => ({
      path: `/approval-actions/${w.approval}/deny`,
      headers: { Authorization: `Bearer ${w.approveToken}` },
    }),
    status: 404,
  },
  // The page API takes only the web session, and changes only from our origin.
  {
    name: "Alice's own change without the page's Origin",
    operation: "PATCH /connections/{id}",
    userId: ALICE,
    call: (w) => ({
      path: `/connections/${w.connection}`,
      body: { status: "BLOCKED" },
      noOrigin: true,
    }),
    status: 403,
  },
  {
    name: "Alice's own change from another origin",
    operation: "PATCH /approvals/{id}",
    userId: ALICE,
    call: (w) => ({
      path: `/approvals/${w.approval}`,
      body: { status: "APPROVED" },
      headers: { Origin: "https://evil.example" },
    }),
    status: 403,
  },
  {
    name: "Alice's own data, read with a bearer token",
    operation: "GET /connections",
    userId: ALICE,
    call: () => ({
      path: "/connections",
      headers: { Authorization: "Bearer x" },
    }),
    status: 401,
  },
  {
    name: "Alice's approval, decided with a bearer token",
    operation: "PATCH /approvals/{id}",
    userId: ALICE,
    call: (w) => ({
      path: `/approvals/${w.approval}`,
      body: { status: "APPROVED" },
      headers: { Authorization: "Bearer x" },
    }),
    status: 401,
  },
];

/** Bob's own page: allowed, but never Alice's data. */
const OWN: Array<{
  operation: string;
  method: Method;
  path: string;
  body?: object;
}> = [
  { operation: "GET /health", method: "get", path: "/health" },
  { operation: "GET /setup", method: "get", path: "/setup" },
  { operation: "GET /connections", method: "get", path: "/connections" },
  {
    operation: "GET /activity",
    method: "get",
    path: `/activity?clientId=${encodeURIComponent(CLIENT)}`,
  },
  { operation: "GET /approvals", method: "get", path: "/approvals" },
  { operation: "GET /acknowledgment", method: "get", path: "/acknowledgment" },
  {
    operation: "PUT /acknowledgment",
    method: "put",
    path: "/acknowledgment",
    body: { version: RISK_NOTICE.version },
  },
  {
    operation: "POST /connections/block-all",
    method: "post",
    path: "/connections/block-all",
  },
];

/**
 * Rows in a stable order, nested includes too: MySQL returns rows without an
 * ORDER BY in no particular order, so a before/after comparison must not
 * depend on it.
 */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(stable)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, stable(inner)]),
  );
}

describe("Connected AI page API (real MySQL)", () => {
  let it_: IntegrationApp;
  let w: World;

  function send(
    userId: string,
    method: Method,
    { path, body, headers = {}, noOrigin = false }: ReturnType<Case["call"]>,
  ) {
    let req = request(it_.app.getHttpServer())
      [method](path)
      .set(it_.as(userId));
    if (!noOrigin) req = req.set("Origin", ORIGIN);
    req = req.set(headers);
    return body ? req.send(body) : req;
  }

  /** Everything of Alice's, as stored. */
  const aliceRows = async () =>
    stable(
      await Promise.all([
        it_.prisma.connection.findMany({
          where: { userId: ALICE },
          include: { scopeOverrides: true },
        }),
        it_.prisma.approval.findMany({ where: { userId: ALICE } }),
        it_.prisma.activityLog.findMany({ where: { userId: ALICE } }),
        it_.prisma.riskAcknowledgment.findMany({ where: { userId: ALICE } }),
        it_.prisma.userState.findMany({ where: { userId: ALICE } }),
      ]),
    );

  function expectNoLeak(text: string, sent: string): void {
    for (const value of [w.connection, w.approval, w.approveToken]) {
      if (!sent.includes(value)) expect(text).not.toContain(value);
    }
  }

  beforeAll(async () => {
    it_ = await startApp();
  });

  afterAll(async () => {
    await it_.close();
  }, 30_000);

  beforeEach(async () => {
    const p = it_.prisma;
    await p.$transaction([
      p.connection.deleteMany(),
      p.approval.deleteMany(),
      p.activityLog.deleteMany(),
      p.riskAcknowledgment.deleteMany(),
      p.userState.deleteMany(),
    ]);
    // What a connected AI client leaves behind: created by MCP traffic in
    // production, written here directly.
    const connection = await p.connection.create({
      data: {
        userId: ALICE,
        clientId: CLIENT,
        status: "ACTIVE",
        activatedAt: new Date(),
        lastScopes: "openid nexus:read todos:write",
      },
    });
    const approveToken = randomBytes(32).toString("base64url");
    const todo = randomUUID();
    const approval = await p.approval.create({
      data: {
        userId: ALICE,
        clientId: CLIENT,
        tool: "todos_delete",
        argsHash: sha256(todo),
        args: { id: todo },
        previewPath: `/api/todos/${todo}`,
        expiresAt: new Date(Date.now() + 5 * 60_000),
        approveTokenHash: sha256(approveToken),
        denyTokenHash: sha256(randomBytes(32).toString("base64url")),
      },
    });
    await p.activityLog.create({
      data: {
        userId: ALICE,
        clientId: CLIENT,
        tool: "todos_list",
        outcome: "ok",
        status: 200,
      },
    });
    await p.riskAcknowledgment.create({
      data: { userId: ALICE, version: RISK_NOTICE.version },
    });
    w = {
      connection: connection.id,
      approval: approval.id,
      approveToken,
      clientId: CLIENT,
    };
  });

  it("covers every route of the API", () => {
    const document = SwaggerModule.createDocument(
      it_.app,
      new DocumentBuilder().build(),
    );
    const listed = new Set([
      ...CASES.map((c) => c.operation),
      ...OWN.map((c) => c.operation),
    ]);
    expect(openApiOperations(document)).toEqual([...listed].sort());
  });

  it.each(CASES)(
    "$name: $status, nothing changes",
    async ({ operation, userId, call, status }) => {
      const before = await aliceRows();
      const sent = call(w);
      const method = operation.split(" ")[0]!.toLowerCase() as Method;
      const res = await send(userId, method, sent);
      expect(res.status).toBe(status);
      expectNoLeak(res.text, sent.path + JSON.stringify(sent.body ?? {}));
      expect(await aliceRows()).toEqual(before);
      expect(it_.published).toEqual([]);
    },
  );

  it.each(OWN)(
    "$operation for Bob never reaches or reveals Alice's data",
    async ({ method, path, body }) => {
      const before = await aliceRows();
      const res = await send(BOB, method, { path, body });
      expect(res.status).toBeLessThan(300);
      expectNoLeak(res.text, "");
      expect(await aliceRows()).toEqual(before);
    },
  );

  it("takes the phone's approve token once, and only for this approval", async () => {
    const approve = () =>
      send(BOB, "post", {
        path: `/approval-actions/${w.approval}/approve`,
        headers: { Authorization: `Bearer ${w.approveToken}` },
        noOrigin: true,
      });
    await approve().then((r) => expect(r.status).toBe(204));
    const row = await it_.prisma.approval.findUniqueOrThrow({
      where: { id: w.approval },
    });
    expect(row).toMatchObject({
      status: "APPROVED",
      decidedVia: "phone",
      approveTokenHash: null,
    });
    expect(it_.published).toEqual([
      expect.objectContaining({ userId: ALICE, event: "approval.decided" }),
    ]);
    await approve().then((r) => expect(r.status).toBe(404));
    it_.published.length = 0;
  });
});
