import { createHash } from "node:crypto";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import request = require("supertest");
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { PrismaService } from "../src/prisma/prisma.service";
import { RISK_NOTICE } from "../src/connections/risk-notice";
import { OIDC_CONFIG } from "@nexusofconstructs/authz";
import {
  createTestOidc,
  type TestOidc,
} from "@nexusofconstructs/authz/testing";

const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const ORIGIN = "https://nexus.test";
// What Traefik's cookie gate puts on after oauth2-proxy (strip-user-headers first).
let IDENTITY: Record<string, string>;
let oidc: TestOidc;

// Signed by a local test issuer, verified for real by the guard (TKT-126).
beforeAll(async () => {
  oidc = await createTestOidc();
  IDENTITY = await oidc.headers({
    userId: "sub-alice",
    email: "alice@example.com",
    username: "alice",
    roles: ["ROLE_USER"],
  });
});

const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  userId: "sub-alice",
  clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  clientName: null,
  redirectHost: null,
  status: "PENDING",
  activatedAt: null,
  blockedAt: null,
  lastScopes: "openid nexus:read",
  scopeOverrides: [],
  firstSeen: new Date("2026-10-05T08:00:00.000Z"),
  lastSeen: new Date("2026-10-05T09:00:00.000Z"),
  ...over,
});

describe("Connected AI page API (e2e)", () => {
  let app: NestExpressApplication;
  let prisma: DeepMockProxy<PrismaService>;

  beforeAll(async () => {
    prisma = mockDeep<PrismaService>();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    prisma.connection.findFirst.mockReset();
    prisma.connection.update.mockReset();
    prisma.connection.findMany.mockResolvedValue([row()] as never);
  });

  const http = () => request(app.getHttpServer());

  it("lists the caller's connections", async () => {
    const res = await http().get("/connections").set(IDENTITY).expect(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({
        id: ID,
        clientHost: "claude.ai",
        status: "PENDING",
      }),
    ]);
    expect(prisma.connection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "sub-alice" } }),
    );
  });

  it("tells the page the connector URL and the account console", async () => {
    const res = await http().get("/setup").set(IDENTITY).expect(200);
    expect(res.body).toEqual({
      connectorUrl: "https://mcp.nexus.test/mcp",
      accountConsoleUrl: "https://auth.nexus.test/realms/nexus/account",
    });
  });

  it("requires the forwarded identity, answering with Problem Details", async () => {
    const res = await http()
      .get("/connections")
      .expect(401)
      .expect("Content-Type", /^application\/problem\+json/);
    expect(res.body).toMatchObject({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
    });
  });

  it("refuses any request carrying a token, even with an identity", async () => {
    await http()
      .get("/connections")
      .set(IDENTITY)
      .set("Authorization", "Bearer something")
      .expect(401);
  });

  describe("PATCH /connections/:id", () => {
    const patch = (body: unknown, origin: string | null = ORIGIN) => {
      const req = http().patch(`/connections/${ID}`).set(IDENTITY);
      if (origin) req.set("Origin", origin);
      return req.send(body as object);
    };

    it("confirms a connection from the platform's own origin", async () => {
      prisma.connection.findFirst.mockResolvedValue(row() as never);
      prisma.connection.update.mockResolvedValue(
        row({ status: "ACTIVE", activatedAt: new Date() }) as never,
      );
      const res = await patch({ status: "ACTIVE" }).expect(200);
      expect(res.body.status).toBe("ACTIVE");
      expect(prisma.connection.findFirst).toHaveBeenCalledWith({
        where: { id: ID, userId: "sub-alice" },
      });
    });

    it.each([
      ["no Origin", null],
      ["another origin", "https://evil.example"],
      ["a same-site subdomain", "https://mcp.nexus.test"],
    ])("refuses a state change from %s with 403", async (_label, origin) => {
      await patch({ status: "ACTIVE" }, origin).expect(403);
      expect(prisma.connection.update).not.toHaveBeenCalled();
    });

    it.each([
      ["PENDING", { status: "PENDING" }],
      ["an unknown field", { status: "ACTIVE", userId: "sub-bob" }],
      ["no status", {}],
    ])("rejects %s with 400", async (_label, body) => {
      await patch(body).expect(400);
      expect(prisma.connection.update).not.toHaveBeenCalled();
    });

    it("rejects an id that isn't a UUID", async () => {
      await http()
        .patch("/connections/not-an-id")
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send({ status: "ACTIVE" })
        .expect(400);
    });

    it("is a 404 for another user's connection", async () => {
      prisma.connection.findFirst.mockResolvedValue(null);
      await patch({ status: "BLOCKED" }).expect(404);
      expect(prisma.connection.update).not.toHaveBeenCalled();
    });
  });

  describe("PUT /connections/:id/permissions/:scope", () => {
    const put = (scope: string, body: unknown) =>
      http()
        .put(`/connections/${ID}/permissions/${scope}`)
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send(body as object);

    it("switches reading off and shows it on the card", async () => {
      prisma.connection.findFirst.mockResolvedValue(row() as never);
      prisma.connection.findUniqueOrThrow.mockResolvedValue(
        row({ scopeOverrides: [{ scope: "nexus:read" }] }) as never,
      );
      const res = await put("nexus:read", { enabled: false }).expect(200);
      expect(res.body.permissions).toEqual([
        {
          scope: "nexus:read",
          label: "Read your Nexus data",
          granted: true,
          enabled: false,
        },
      ]);
      expect(prisma.scopeOverride.upsert).toHaveBeenCalled();
    });

    it("is a 404 for a permission no tool needs", async () => {
      await put("files:delete", { enabled: false }).expect(404);
    });

    it("rejects a body without a boolean", async () => {
      await put("nexus:read", { enabled: "no" }).expect(400);
    });

    it("refuses a cross-origin switch", async () => {
      await http()
        .put(`/connections/${ID}/permissions/nexus:read`)
        .set(IDENTITY)
        .set("Origin", "https://evil.example")
        .send({ enabled: true })
        .expect(403);
    });
  });

  describe("GET /activity", () => {
    it("lists the caller's activity, filtered and paged", async () => {
      prisma.activityLog.findMany.mockResolvedValue([
        {
          id: ID,
          userId: "sub-alice",
          clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
          tool: "todos_create",
          outcome: "SWITCHED_OFF",
          status: null,
          createdAt: new Date("2026-10-05T10:00:00.000Z"),
        },
      ] as never);
      const res = await http()
        .get("/activity")
        .query({
          limit: 10,
          clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
        })
        .set(IDENTITY)
        .expect(200);
      expect(res.body).toEqual({
        items: [
          expect.objectContaining({
            tool: "todos_create",
            outcome: "SWITCHED_OFF",
            clientHost: "claude.ai",
          }),
        ],
        nextCursor: null,
      });
      expect(prisma.activityLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: "sub-alice",
            clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
          },
          take: 11,
        }),
      );
    });

    it.each([
      ["a limit above 100", { limit: 500 }],
      ["an unknown query field", { userId: "sub-bob" }],
      ["a forged cursor", { cursor: "bm9wZQ" }],
    ])("rejects %s with 400", async (_label, query) => {
      await http().get("/activity").query(query).set(IDENTITY).expect(400);
    });
  });

  describe("approvals", () => {
    const APPROVAL = "11111111-2222-4333-8444-555555555555";
    const approval = (over: Record<string, unknown> = {}) => ({
      id: APPROVAL,
      userId: "sub-alice",
      clientId: "https://claude.ai/oauth/claude-code-client-metadata",
      tool: "todos_delete",
      argsHash: "x".repeat(64),
      args: { id: ID },
      previewPath: `/api/todos/${ID}`,
      status: "PENDING",
      createdAt: new Date("2026-10-05T10:00:00.000Z"),
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      decidedAt: null,
      usedAt: null,
      ...over,
    });

    beforeEach(() => {
      prisma.approval.findFirst.mockReset();
      prisma.approval.updateMany.mockReset();
    });

    it("lists the caller's waiting approvals", async () => {
      prisma.approval.findMany.mockResolvedValue([approval()] as never);
      const res = await http().get("/approvals").set(IDENTITY).expect(200);
      expect(res.body.items).toEqual([
        expect.objectContaining({
          id: APPROVAL,
          tool: "todos_delete",
          clientHost: "claude.ai",
          args: { id: ID },
          status: "PENDING",
        }),
      ]);
      expect(prisma.approval.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: "sub-alice",
            status: "PENDING",
          }),
        }),
      );
    });

    it("approves from the platform's own origin", async () => {
      prisma.approval.findFirst.mockResolvedValue(approval() as never);
      prisma.approval.updateMany.mockResolvedValue({ count: 1 });
      await http()
        .patch(`/approvals/${APPROVAL}`)
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send({ status: "APPROVED" })
        .expect(200);
      expect(prisma.approval.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: APPROVAL,
            userId: "sub-alice",
            status: "PENDING",
          }),
        }),
      );
    });

    it("is a 404 for someone else's approval, read or decided", async () => {
      prisma.approval.findFirst.mockResolvedValue(null);
      await http().get(`/approvals/${APPROVAL}`).set(IDENTITY).expect(404);
      await http()
        .patch(`/approvals/${APPROVAL}`)
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send({ status: "APPROVED" })
        .expect(404);
      expect(prisma.approval.updateMany).not.toHaveBeenCalled();
    });

    it("is a 409 for an approval that is no longer waiting", async () => {
      prisma.approval.findFirst.mockResolvedValue(
        approval({ status: "EXPIRED" }) as never,
      );
      prisma.approval.updateMany.mockResolvedValue({ count: 0 });
      await http()
        .patch(`/approvals/${APPROVAL}`)
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send({ status: "DENIED" })
        .expect(409);
    });

    it.each([
      [
        "a token (the agent itself)",
        { Authorization: "Bearer agent-token", Origin: ORIGIN },
        401,
      ],
      ["another origin", { Origin: "https://mcp.nexus.test" }, 403],
      ["no origin", {}, 403],
    ])("refuses a decision from %s", async (_label, headers, status) => {
      await http()
        .patch(`/approvals/${APPROVAL}`)
        .set(IDENTITY)
        .set(headers as Record<string, string>)
        .send({ status: "APPROVED" })
        .expect(status);
      expect(prisma.approval.updateMany).not.toHaveBeenCalled();
    });

    it("rejects any other decision", async () => {
      await http()
        .patch(`/approvals/${APPROVAL}`)
        .set(IDENTITY)
        .set("Origin", ORIGIN)
        .send({ status: "USED" })
        .expect(400);
    });

    describe("from the phone (ntfy buttons)", () => {
      const TOKEN = "approve-token_0123456789";
      const hash = (t: string) => createHash("sha256").update(t).digest("hex");
      const waiting = approval({
        approveTokenHash: hash(TOKEN),
        denyTokenHash: hash("deny-token"),
      });

      beforeEach(() => {
        prisma.approval.findUnique.mockReset();
        prisma.approval.findUnique.mockResolvedValue(waiting as never);
      });

      it("approves with the approve token alone, no session", async () => {
        prisma.approval.updateMany.mockResolvedValue({ count: 1 });
        await http()
          .post(`/approval-actions/${APPROVAL}/approve`)
          .set("Authorization", `Bearer ${TOKEN}`)
          .expect(204);
        expect(prisma.approval.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({
            id: APPROVAL,
            status: "PENDING",
            approveTokenHash: hash(TOKEN),
          }),
          data: expect.objectContaining({
            status: "APPROVED",
            decidedVia: "phone",
            approveTokenHash: null,
            denyTokenHash: null,
          }),
        });
      });

      it.each([
        ["no token", undefined, "approve"],
        ["a wrong token", "Bearer guess", "approve"],
        ["the approve token for deny", `Bearer ${TOKEN}`, "deny"],
        ["a token in another scheme", `Basic ${TOKEN}`, "approve"],
        ["an unknown decision", `Bearer ${TOKEN}`, "maybe"],
      ])("is a 404 with %s", async (_label, authorization, decision) => {
        const req = http().post(`/approval-actions/${APPROVAL}/${decision}`);
        if (authorization) req.set("Authorization", authorization);
        await req.expect(404);
        expect(prisma.approval.updateMany).not.toHaveBeenCalled();
      });

      it("is a 404 once the approval was decided or ran out", async () => {
        prisma.approval.updateMany.mockResolvedValue({ count: 0 });
        await http()
          .post(`/approval-actions/${APPROVAL}/approve`)
          .set("Authorization", `Bearer ${TOKEN}`)
          .expect(404);
      });

      it("is a 404 for an unknown approval", async () => {
        prisma.approval.findUnique.mockResolvedValue(null);
        await http()
          .post(`/approval-actions/${APPROVAL}/approve`)
          .set("Authorization", `Bearer ${TOKEN}`)
          .expect(404);
      });
    });
  });

  it("disconnects everything with POST /connections/block-all", async () => {
    prisma.approval.updateMany.mockResolvedValue({ count: 0 });
    prisma.$transaction.mockResolvedValue([{ count: 3 }, {}] as never);
    const res = await http()
      .post("/connections/block-all")
      .set(IDENTITY)
      .set("Origin", ORIGIN)
      .expect(200);
    expect(res.body).toEqual({ blocked: 3 });
  });

  it("shows and accepts the risk notice", async () => {
    prisma.riskAcknowledgment.findUnique.mockResolvedValue(null);
    const shown = await http().get("/acknowledgment").set(IDENTITY).expect(200);
    expect(shown.body).toMatchObject({
      currentVersion: RISK_NOTICE.version,
      accepted: false,
    });
    expect(shown.body.notice.length).toBeGreaterThan(2);

    prisma.riskAcknowledgment.upsert.mockResolvedValue({
      acceptedAt: new Date("2026-10-05T10:00:00.000Z"),
    } as never);
    const accepted = await http()
      .put("/acknowledgment")
      .set(IDENTITY)
      .set("Origin", ORIGIN)
      .send({ version: RISK_NOTICE.version })
      .expect(200);
    expect(accepted.body).toMatchObject({
      accepted: true,
      acceptedAt: "2026-10-05T10:00:00.000Z",
    });

    await http()
      .put("/acknowledgment")
      .set(IDENTITY)
      .set("Origin", ORIGIN)
      .send({ version: RISK_NOTICE.version + 1 })
      .expect(409);
  });
});
