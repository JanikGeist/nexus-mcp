import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { mockDeep } from "jest-mock-extended";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { SignJWT } from "jose";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { PrismaService } from "../src/prisma/prisma.service";
import { SIGNING_KEYS } from "../src/auth/token-verifier";
import { TokenExchanger } from "../src/auth/token-exchange";
import { ToolRegistry } from "../src/tools/tool-registry";
import { ApiToolRunner } from "../src/tools/api-tool-runner";
import { realmKeys } from "./support/tokens";
import { todosSpec } from "./fixtures/todos-openapi";

const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";

describe("API tools (e2e)", () => {
  let app: NestExpressApplication;
  let realm: Awaited<ReturnType<typeof realmKeys>>;
  let baseUrl: string;
  const apiCalls: string[] = [];

  beforeAll(async () => {
    process.env["MCP_SPEC_SOURCES"] =
      "todos=http://nexus-todos:3000/openapi.json";
    process.env["MCP_CLIENT_SECRET"] = "mcp-secret";
    realm = await realmKeys();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaService>())
      .overrideProvider(SIGNING_KEYS)
      .useValue(realm.keys)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();

    // The services, Keycloak and Traefik, simulated.
    app.get(ToolRegistry).fetchFn = async () =>
      new Response(JSON.stringify(todosSpec()));
    app.get(TokenExchanger).fetchFn = async (_url, init) => {
      const body = Object.fromEntries(init!.body as URLSearchParams);
      const token = await new SignJWT({
        aud: "nexus-api",
        scope: `openid ${body["scope"]}`,
      })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject("sub-alice")
        .sign(new TextEncoder().encode("k".repeat(32)));
      return new Response(
        JSON.stringify({ access_token: token, expires_in: 300 }),
      );
    };
    app.get(ApiToolRunner).fetchFn = async (url, init) => {
      apiCalls.push(
        `${String(url)} ${(init!.headers as Record<string, string>)["authorization"]?.slice(0, 12)}`,
      );
      return new Response(
        JSON.stringify([{ id: ID, title: "Buy milk", status: "OPEN" }]),
      );
    };

    configureApp(app);
    await app.listen(0, "127.0.0.1");
    baseUrl = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  });

  afterAll(async () => {
    delete process.env["MCP_SPEC_SOURCES"];
    delete process.env["MCP_CLIENT_SECRET"];
    await app.close();
  });

  beforeEach(() => {
    apiCalls.length = 0;
  });

  async function connect(
    mode: "legacy" | { pin: string } = { pin: "2026-07-28" },
  ) {
    const client = new Client(
      { name: "e2e", version: "1.0.0" },
      { versionNegotiation: { mode } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${await realm.sign()}` },
        },
      }),
    );
    return client;
  }

  it("lists whoami and the services' @McpTool GET operations only", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "nexus.whoami",
        "todos.get",
        "todos.labels",
        "todos.list",
      ]);
      const list = tools.find((t) => t.name === "todos.list")!;
      expect(list.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
      expect(list.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
    } finally {
      await client.close();
    }
  });

  it.each([
    ["2026-07-28", { pin: "2026-07-28" }],
    ["2025-11-25", "legacy" as const],
  ])(
    "calls todos.list over %s with an exchanged token through the public URL",
    async (_label, mode) => {
      const client = await connect(mode);
      try {
        const result = await client.callTool({
          name: "todos.list",
          arguments: { day: "2026-10-04", status: "OPEN" },
        });
        expect(result.isError).toBeFalsy();
        expect((result.content as Array<{ text: string }>)[0]!.text).toContain(
          "Buy milk",
        );
        expect(apiCalls).toEqual([
          "https://nexus.test/api/todos?day=2026-10-04&status=OPEN Bearer eyJhb",
        ]);
      } finally {
        await client.close();
      }
    },
  );

  it.each([
    ["an extra property", "todos.list", { day: "2026-10-04", admin: true }],
    ["an id of ..", "todos.get", { id: ".." }],
    ["an id of .", "todos.get", { id: "." }],
    ["an empty id", "todos.get", { id: "" }],
    ["an id of ../x", "todos.get", { id: "../x" }],
    ["a missing id", "todos.get", {}],
  ])(
    "answers %s with an isError result and no API call",
    async (_label, name, args) => {
      const client = await connect();
      try {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect(apiCalls).toEqual([]);
      } finally {
        await client.close();
      }
    },
  );
});
