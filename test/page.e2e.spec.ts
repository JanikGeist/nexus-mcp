import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import request = require("supertest");
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { PrismaService } from "../src/prisma/prisma.service";
import { RISK_NOTICE } from "../src/connections/risk-notice";

const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const ORIGIN = "https://nexus.test";
// What Traefik's cookie gate puts on after oauth2-proxy (strip-user-headers first).
const IDENTITY = {
  "x-auth-request-user": "sub-alice",
  "x-auth-request-email": "alice@example.com",
  "x-auth-request-preferred-username": "alice",
  "x-auth-request-groups": "role:ROLE_USER",
};

const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  userId: "sub-alice",
  clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  clientName: null,
  redirectHost: null,
  status: "PENDING",
  activatedAt: null,
  blockedAt: null,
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

  it("requires the forwarded identity", async () => {
    await http().get("/connections").expect(401);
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

  it("disconnects everything with POST /connections/block-all", async () => {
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
