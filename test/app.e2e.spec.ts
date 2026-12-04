import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import request = require("supertest");
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { PrismaService } from "../src/prisma/prisma.service";
import { SIGNING_KEYS } from "../src/auth/token-verifier";
import { ConnectionsService } from "../src/connections/connections.service";
import { CLAUDE_CLIENT, RESOURCE, realmKeys } from "./support/tokens";

const PRM_URL =
  "https://mcp.nexus.test/.well-known/oauth-protected-resource/mcp";

describe("nexus-mcp HTTP (e2e)", () => {
  let app: NestExpressApplication;
  let prisma: DeepMockProxy<PrismaService>;
  let realm: Awaited<ReturnType<typeof realmKeys>>;
  let baseUrl: string;

  beforeAll(async () => {
    realm = await realmKeys();
    prisma = mockDeep<PrismaService>();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(SIGNING_KEYS)
      .useValue(realm.keys)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.listen(0, "127.0.0.1");
    baseUrl = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    // Each test starts with no recent write of last_seen (once a minute).
    (
      app.get(ConnectionsService) as unknown as {
        touched: Map<string, unknown>;
      }
    ).touched.clear();
    prisma.connection.updateMany.mockReset();
    prisma.connection.updateMany.mockResolvedValue({ count: 1 });
    prisma.connection.findUnique.mockReset();
    prisma.riskAcknowledgment.count.mockReset();
    prisma.userState.findUnique.mockResolvedValue(null);
  });

  async function connect(token: string, mode: "legacy" | { pin: string }) {
    const client = new Client(
      { name: "e2e", version: "1.0.0" },
      { versionNegotiation: { mode } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  }

  it("serves /health without a token", async () => {
    await request(app.getHttpServer())
      .get("/health")
      .expect(200, { status: "ok" });
  });

  it.each([
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource",
  ])("serves the protected resource metadata at %s", async (path) => {
    const res = await request(app.getHttpServer()).get(path).expect(200);
    expect(res.body).toEqual({
      resource: RESOURCE,
      authorization_servers: ["https://auth.nexus.test/realms/nexus"],
      scopes_supported: ["nexus:read"],
      bearer_methods_supported: ["header"],
      resource_name: "Nexus of Constructs",
    });
  });

  it("challenges a request without a token with resource_metadata and scope", async () => {
    const res = await request(app.getHttpServer())
      .post("/mcp")
      .send({})
      .expect(401);
    expect(res.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${PRM_URL}", scope="nexus:read"`,
    );
  });

  it("ignores a spoofed X-Auth-Request-User header", async () => {
    await request(app.getHttpServer())
      .post("/mcp")
      .set("X-Auth-Request-User", "sub-alice")
      .set("X-Auth-Request-Groups", "role:ROLE_ADMIN")
      .send({})
      .expect(401);
  });

  it.each([
    ["another audience", { aud: "oauth2-proxy" }],
    ["a first-party client", { azp: "oauth2-proxy" }],
  ])("answers invalid_token for %s", async (_label, claims) => {
    const res = await request(app.getHttpServer())
      .post("/mcp")
      .set("Authorization", `Bearer ${await realm.sign(claims)}`)
      .send({})
      .expect(401);
    expect(res.headers["www-authenticate"]).toMatch(
      /^Bearer error="invalid_token", error_description="[^"]+", resource_metadata="/,
    );
    expect(res.body.error).toBe("invalid_token");
  });

  it("answers invalid_token for an expired token", async () => {
    const expired = await realm.sign(
      {},
      { expiresIn: Math.floor(Date.now() / 1000) - 120 },
    );
    const res = await request(app.getHttpServer())
      .post("/mcp")
      .set("Authorization", `Bearer ${expired}`)
      .send({})
      .expect(401);
    expect(res.body).toEqual({
      error: "invalid_token",
      error_description: "token expired",
    });
  });

  it("answers insufficient_scope without nexus:read", async () => {
    const res = await request(app.getHttpServer())
      .post("/mcp")
      .set("Authorization", `Bearer ${await realm.sign({ scope: "openid" })}`)
      .send({})
      .expect(403);
    expect(res.headers["www-authenticate"]).toContain(
      'error="insufficient_scope"',
    );
    expect(res.headers["www-authenticate"]).toContain('scope="nexus:read"');
  });

  it("refuses a browser origin that is not allowed, before authentication", async () => {
    await request(app.getHttpServer())
      .post("/mcp")
      .set("Origin", "https://evil.example")
      .set("Authorization", `Bearer ${await realm.sign()}`)
      .send({})
      .expect(403, { error: "origin_not_allowed" });
  });

  it("answers the CORS preflight of an allowed origin without credentials", async () => {
    const res = await request(app.getHttpServer())
      .options("/mcp")
      .set("Origin", "https://claude.ai")
      .set("Access-Control-Request-Method", "POST")
      .expect(204);
    expect(res.headers["access-control-allow-origin"]).toBe(
      "https://claude.ai",
    );
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(res.headers["access-control-allow-headers"]).toContain(
      "mcp-protocol-version",
    );
  });

  it("rejects an unsupported MCP-Protocol-Version with 400", async () => {
    await request(app.getHttpServer())
      .post("/mcp")
      .set("Authorization", `Bearer ${await realm.sign()}`)
      .set("Accept", "application/json, text/event-stream")
      .set("MCP-Protocol-Version", "1999-01-01")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      .expect(400);
  });

  it("does not expose other paths", async () => {
    await request(app.getHttpServer()).get("/docs").expect(404);
  });

  it("rejects a modern request whose Mcp-Method header does not match the body", async () => {
    // Capture a genuine 2026-07-28 tools/list request from the SDK client, then replay it with a wrong header.
    let captured: { headers: Record<string, string>; body: string } | undefined;
    const token = await realm.sign();
    const client = new Client(
      { name: "e2e", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        fetch: async (url, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes('"tools/list"')) {
            captured = {
              headers: Object.fromEntries(new Headers(init?.headers).entries()),
              body,
            };
          }
          return fetch(url, init);
        },
      }),
    );
    await client.listTools();
    await client.close();
    expect(captured?.headers["mcp-method"]).toBe("tools/list");

    const replay = request(app.getHttpServer()).post("/mcp");
    for (const [name, value] of Object.entries(captured!.headers))
      replay.set(name, value);
    const res = await replay
      .set("Mcp-Method", "tools/call")
      .send(captured!.body);
    expect(res.status).toBe(400);
  });

  it.each([
    ["2026-07-28 (modern)", { pin: "2026-07-28" }],
    ["2025-11-25 (legacy)", "legacy" as const],
  ])(
    "lists and calls nexus_whoami over %s and records the connection",
    async (_label, mode) => {
      // Accepted notice, confirmed connection.
      prisma.riskAcknowledgment.count.mockResolvedValue(1);
      prisma.connection.findUnique.mockResolvedValue({
        status: "ACTIVE",
        activatedAt: new Date(),
        scopeOverrides: [],
      } as never);
      const client = await connect(await realm.sign(), mode);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(["nexus_whoami"]);

        const result = await client.callTool({
          name: "nexus_whoami",
          arguments: {},
        });
        const [block] = result.content as Array<{ type: string; text: string }>;
        expect(block!.text).toMatch(
          /^<(nexus-data-[0-9a-f]{8}) tool="nexus_whoami">\n[\s\S]*\n<\/\1>\n/,
        );
        const body = JSON.parse(
          block!.text.slice(
            block!.text.indexOf("{"),
            block!.text.lastIndexOf("}") + 1,
          ),
        );
        expect(body).toMatchObject({
          username: "alice",
          timeZone: "Europe/Berlin",
          today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          isoWeekLabel: expect.stringMatching(/^\d{4}-W\d{2}$/),
          writePermissions: [],
        });
      } finally {
        await client.close();
      }
      // Recorded once, not on every JSON-RPC message (initialize, tools/list,
      // tools/call each are one).
      expect(prisma.connection.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.connection.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: "sub-alice", clientId: CLAUDE_CLIENT },
        }),
      );
    },
  );

  describe("nexus_whoami date context and permissions", () => {
    const accepted = () => {
      prisma.riskAcknowledgment.count.mockResolvedValue(1);
      prisma.connection.findUnique.mockResolvedValue({
        status: "ACTIVE",
        activatedAt: new Date(),
        scopeOverrides: [],
      } as never);
    };
    const whoami = async (token: string, mode: "legacy" | { pin: string }) => {
      const client = await connect(token, mode);
      try {
        const result = await client.callTool({
          name: "nexus_whoami",
          arguments: {},
        });
        const [block] = result.content as Array<{ text: string }>;
        return {
          instructions: client.getInstructions(),
          body: JSON.parse(
            block!.text.slice(
              block!.text.indexOf("{"),
              block!.text.lastIndexOf("}") + 1,
            ),
          ) as Record<string, unknown>,
        };
      } finally {
        await client.close();
      }
    };

    afterEach(() => {
      jest.useRealTimers();
      prisma.scopeOverride.count.mockReset();
    });

    it.each([
      ["2026-07-28 (modern)", { pin: "2026-07-28" }],
      ["2025-11-25 (legacy)", "legacy" as const],
    ])(
      "on 2026-12-31 at 23:30 UTC (%s) says 2027-01-01 in Berlin, week 2026-W53, the switched-on write permissions, and tells clients to ask it for the date",
      async (_label, mode) => {
        accepted();
        // Signed with the real clock, then only Date is faked (timers and I/O keep running).
        const token = await realm.sign(
          { scope: "openid nexus:read todos:write meals:write" },
          { expiresIn: "60d" },
        );
        // The user switched meals:write off.
        prisma.scopeOverride.count.mockImplementation((async (args: {
          where: { scope: string };
        }) => (args.where.scope === "meals:write" ? 1 : 0)) as never);
        jest.useFakeTimers({
          now: new Date("2026-12-31T23:30:00Z"),
          doNotFake: [
            "hrtime",
            "nextTick",
            "performance",
            "queueMicrotask",
            "requestAnimationFrame",
            "cancelAnimationFrame",
            "requestIdleCallback",
            "cancelIdleCallback",
            "setImmediate",
            "clearImmediate",
            "setInterval",
            "clearInterval",
            "setTimeout",
            "clearTimeout",
          ],
        });

        const { body, instructions } = await whoami(token, mode);

        expect(body).toMatchObject({
          username: "alice",
          today: "2027-01-01",
          weekday: "Friday",
          isoYear: 2026,
          isoWeek: 53,
          isoWeekLabel: "2026-W53",
          timeZone: "Europe/Berlin",
          writePermissions: ["todos:write"],
        });
        expect(instructions).toContain("Dates are Europe/Berlin");
        expect(instructions).toContain("nexus_whoami");
      },
    );
  });

  it.each([
    [
      "the notice isn't accepted",
      0,
      "ACTIVE",
      /accept the AI connector terms at https:\/\/nexus\.test\/ai/,
    ],
    [
      "the connection is pending",
      1,
      "PENDING",
      /new AI connection: the user has to confirm it/,
    ],
    [
      "the connection is disconnected",
      1,
      "BLOCKED",
      /disconnected by the user/,
    ],
  ])(
    "refuses every tool while %s",
    async (_label, accepted, status, message) => {
      prisma.riskAcknowledgment.count.mockResolvedValue(accepted);
      prisma.connection.findUnique.mockResolvedValue({
        status,
        activatedAt: null,
      } as never);
      const client = await connect(await realm.sign(), { pin: "2026-07-28" });
      try {
        const result = await client.callTool({
          name: "nexus_whoami",
          arguments: {},
        });
        expect(result.isError).toBe(true);
        expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(
          message,
        );
      } finally {
        await client.close();
      }
    },
  );
});
