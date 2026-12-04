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
import { ApiToolRunner, MISMATCH_NOTE } from "../src/tools/api-tool-runner";
import { AccessService, type Denial } from "../src/connections/access.service";
import { ActivityService } from "../src/connections/activity.service";
import {
  ApprovalFlow,
  type ApprovalGate,
  type GateOptions,
} from "../src/approvals/approval-flow";
import { BulkWriteGuard } from "../src/approvals/bulk-write-guard";
import { realmKeys } from "./support/tokens";
import { todosSpec } from "./fixtures/todos-openapi";

const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";

describe("API tools (e2e)", () => {
  let app: NestExpressApplication;
  let realm: Awaited<ReturnType<typeof realmKeys>>;
  let baseUrl: string;
  const apiCalls: string[] = [];
  // What the Connected AI page decided (scope -> refusal) and what it logged.
  const access = { denied: new Map<string, Denial>() };
  const activity: unknown[] = [];
  // What the approval step answers next, and what it was asked.
  let nextGate: ApprovalGate = { kind: "run", args: {} };
  const approvalCalls: Array<{ args: unknown; options: GateOptions }> = [];
  // What the bulk-write guard answers next (undefined: the call may run).
  let nextBulk: ApprovalGate | undefined;
  const bulkCalls: string[] = [];
  const exchangedScopes: string[] = [];
  const responses: Response[] = [];
  // What the simulated service answers: a todo and a page of one, in one object
  // (the schemas are open), so it conforms to todos_list and todos_create alike.
  const todoView = {
    id: ID,
    ownerUserId: "sub-alice",
    title: "Buy milk",
    description: null,
    dueDate: null,
    priority: 2,
    status: "OPEN",
    completedAt: null,
    recurringTodoId: null,
    createdAt: "2026-10-04T08:00:00.000Z",
    updatedAt: "2026-10-04T08:00:00.000Z",
    labels: [],
  };
  const defaultBody: unknown = {
    ...todoView,
    items: [todoView],
    nextCursor: null,
  };
  let apiBody: unknown = defaultBody;
  // When set, the simulated service answers with exactly this text (no JSON).
  let apiRaw: string | undefined;

  beforeAll(async () => {
    process.env["MCP_SPEC_SOURCES"] =
      "todos=http://nexus-todos:3000/openapi.json";
    process.env["MCP_CLIENT_SECRET"] = "mcp-secret";
    // Every test connects and calls: more than the default 60 a minute.
    process.env["MCP_RATE_LIMIT_PER_MINUTE"] = "1000";
    realm = await realmKeys();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaService>())
      .overrideProvider(SIGNING_KEYS)
      .useValue(realm.keys)
      // Notice accepted, connection confirmed: covered in app.e2e and access.service.spec.
      .overrideProvider(AccessService)
      .useValue({
        denial: async (_u: string, _c: string, scope: string) =>
          access.denied.get(scope),
        isSwitchedOff: async (_u: string, _c: string, scope: string) =>
          access.denied.get(scope)?.outcome === "SWITCHED_OFF",
      })
      .overrideProvider(ApprovalFlow)
      .useValue({
        gate: async (
          _u: string,
          _a: unknown,
          _t: unknown,
          args: Record<string, unknown>,
          options: GateOptions,
        ) => {
          approvalCalls.push({ args, options });
          return nextGate;
        },
      })
      .overrideProvider(BulkWriteGuard)
      .useValue({
        gate: async (_u: string, _a: unknown, tool: { name: string }) => {
          bulkCalls.push(tool.name);
          return nextBulk;
        },
      })
      .overrideProvider(ActivityService)
      .useValue({ record: async (entry: unknown) => void activity.push(entry) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();

    // The services, Keycloak and Traefik, simulated.
    app.get(ToolRegistry).fetchFn = async () =>
      new Response(JSON.stringify(todosSpec()));
    app.get(TokenExchanger).fetchFn = async (_url, init) => {
      const body = Object.fromEntries(init!.body as URLSearchParams);
      exchangedScopes.push(body["scope"]!);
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
        `${init!.method} ${String(url)} ${(init!.headers as Record<string, string>)["authorization"]?.slice(0, 12)}${init!.body ? ` ${String(init!.body)}` : ""}`,
      );
      return new Response(apiRaw ?? JSON.stringify(apiBody));
    };

    configureApp(app);
    await app.listen(0, "127.0.0.1");
    baseUrl = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  });

  afterAll(async () => {
    delete process.env["MCP_SPEC_SOURCES"];
    delete process.env["MCP_CLIENT_SECRET"];
    delete process.env["MCP_RATE_LIMIT_PER_MINUTE"];
    await app.close();
  });

  beforeEach(() => {
    access.denied.clear();
    approvalCalls.length = 0;
    bulkCalls.length = 0;
    nextBulk = undefined;
    activity.length = 0;
    apiCalls.length = 0;
    exchangedScopes.length = 0;
    responses.length = 0;
    apiBody = defaultBody;
    apiRaw = undefined;
  });

  async function connect(
    mode: "legacy" | { pin: string } = { pin: "2026-07-28" },
    scope = "openid nexus:read",
  ) {
    const client = new Client(
      { name: "e2e", version: "1.0.0" },
      { versionNegotiation: { mode } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${await realm.sign({ scope })}` },
        },
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          responses.push(response.clone());
          return response;
        },
      }),
    );
    return client;
  }

  it("lists whoami and the services' @McpTool operations, write tools included", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "nexus_whoami",
        "todos_complete",
        "todos_create",
        "todos_delete",
        "todos_get",
        "todos_labels",
        "todos_list",
        "todos_update",
      ]);
      const list = tools.find((t) => t.name === "todos_list")!;
      expect(list.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
      expect(list.description).not.toMatch(/permission/);
      const create = tools.find((t) => t.name === "todos_create")!;
      expect(create.description).toBe(
        "Creates a todo. Requires the permission todos:write; the user is asked to grant it on first use.",
      );
      expect(create.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(
        tools.find((t) => t.name === "todos_update")!.annotations,
      ).toMatchObject({ destructiveHint: true, idempotentHint: true });
      expect(list.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      // The result shape is told up front, for the routes that declare one.
      expect(list.outputSchema).toMatchObject({
        type: "object",
        required: ["items", "nextCursor"],
        properties: {
          items: { type: "array", items: { type: "object" } },
          nextCursor: { type: ["string", "null"] },
        },
      });
      expect(
        tools.find((t) => t.name === "todos_get")!.outputSchema,
      ).toBeDefined();
      for (const name of ["todos_delete", "todos_labels", "nexus_whoami"]) {
        expect(
          tools.find((t) => t.name === name)!.outputSchema,
        ).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  it.each([
    ["2026-07-28", { pin: "2026-07-28" }],
    ["2025-11-25", "legacy" as const],
  ])(
    "calls todos_list over %s with an exchanged token through the public URL",
    async (_label, mode) => {
      const client = await connect(mode);
      try {
        const result = await client.callTool({
          name: "todos_list",
          arguments: { day: "2026-10-04", status: "OPEN" },
        });
        expect(result.isError).toBeFalsy();
        expect((result.content as Array<{ text: string }>)[0]!.text).toContain(
          "Buy milk",
        );
        expect(apiCalls).toEqual([
          "GET https://nexus.test/api/todos?day=2026-10-04&status=OPEN Bearer eyJhb",
        ]);
      } finally {
        await client.close();
      }
    },
  );

  describe("structured results", () => {
    const page = {
      items: [
        {
          id: ID,
          title: "Buy <b>milk</b> & eggs",
          description: null,
          dueDate: "2026-10-04T00:00:00.000Z",
          priority: 2,
          status: "OPEN",
          labels: [{ id: ID, name: "Home", color: null }],
        },
      ],
      nextCursor: null,
    };

    it.each([
      ["2026-07-28", { pin: "2026-07-28" }],
      ["2025-11-25", "legacy" as const],
    ])(
      "returns the page as structuredContent next to the framed text over %s",
      async (_label, mode) => {
        apiBody = page;
        const client = await connect(mode);
        try {
          const result = await client.callTool({
            name: "todos_list",
            arguments: {},
          });
          expect(result.isError).toBeFalsy();
          // The data as the service sent it (unescaped), marked as untrusted.
          expect(result.structuredContent).toEqual(page);
          expect(result._meta).toMatchObject({ "nexus/trust": "data" });
          const text = (result.content as Array<{ text: string }>)[0]!.text;
          expect(text).toMatch(/^<nexus-data-[0-9a-f]{8} tool="todos_list">/);
          expect(text).toContain("\\u003cb\\u003e");
        } finally {
          await client.close();
        }
      },
    );

    it.each([
      ["2026-07-28", { pin: "2026-07-28" }],
      ["2025-11-25", "legacy" as const],
    ])(
      "answers a mismatching result with isError and a note, not a protocol error, over %s",
      async (_label, mode) => {
        apiBody = { items: [{ id: ID, title: 7 }], nextCursor: null };
        const client = await connect(mode);
        try {
          // The SDK client throws "has an output schema but did not return
          // structured content" for a non-error result without it; an isError
          // result is exempt, so this must resolve.
          const result = await client.callTool({
            name: "todos_list",
            arguments: {},
          });
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toBeUndefined();
          expect(result._meta?.["nexus/trust"]).toBeUndefined();
          const blocks = result.content as Array<{ text: string }>;
          expect(blocks[0]!.text).toBe(MISMATCH_NOTE);
          expect(blocks[1]!.text).toMatch(/^<nexus-data-[0-9a-f]{8} tool="/);
          expect(blocks[1]!.text).toContain('"title": 7');
        } finally {
          await client.close();
        }
      },
    );

    it.each([
      ["2026-07-28", { pin: "2026-07-28" }],
      ["2025-11-25", "legacy" as const],
    ])(
      "answers an empty 2xx of a tool with an output schema the same way over %s",
      async (_label, mode) => {
        apiRaw = "";
        const client = await connect(mode);
        try {
          const result = await client.callTool({
            name: "todos_list",
            arguments: {},
          });
          expect(result.isError).toBe(true);
          expect((result.content as Array<{ text: string }>)[0]!.text).toBe(
            MISMATCH_NOTE,
          );
          // Recorded as what the service did (200), not as a failure.
          expect(activity.at(-1)).toMatchObject({ outcome: "OK" });
        } finally {
          await client.close();
        }
      },
    );
  });

  it.each([
    ["an extra property", "todos_list", { day: "2026-10-04", admin: true }],
    ["an id of ..", "todos_get", { id: ".." }],
    ["an id of .", "todos_get", { id: "." }],
    ["an empty id", "todos_get", { id: "" }],
    ["an id of ../x", "todos_get", { id: "../x" }],
    ["a missing id", "todos_get", {}],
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

  describe("step-up for write tools", () => {
    const create = {
      name: "todos_create",
      arguments: { title: "Call the landlord", dueDate: "2026-10-06" },
    };

    it.each([
      ["2026-07-28", { pin: "2026-07-28" }],
      ["2025-11-25", "legacy" as const],
    ])(
      "answers a read-only token with a 403 scope challenge over %s, before any exchange or API call",
      async (_label, mode) => {
        const client = await connect(mode);
        try {
          await expect(client.callTool(create)).rejects.toThrow();
          const challenge = responses.at(-1)!;
          expect(challenge.status).toBe(403);
          expect(challenge.headers.get("www-authenticate")).toBe(
            'Bearer error="insufficient_scope", error_description="This action needs the permission todos:write", ' +
              'scope="todos:write nexus:read", ' +
              'resource_metadata="https://mcp.nexus.test/.well-known/oauth-protected-resource/mcp"',
          );
          expect(exchangedScopes).toEqual([]);
          expect(apiCalls).toEqual([]);
        } finally {
          await client.close();
        }
      },
    );

    it("creates the todo once the token carries todos:write, with a token of only that scope", async () => {
      const client = await connect(
        { pin: "2026-07-28" },
        "openid nexus:read todos:write",
      );
      try {
        const result = await client.callTool(create);
        expect(result.isError).toBeFalsy();
        expect(exchangedScopes).toEqual(["todos:write"]);
        expect(apiCalls).toEqual([
          'POST https://nexus.test/api/todos Bearer eyJhb {"title":"Call the landlord","dueDate":"2026-10-06"}',
        ]);

        // Reading still works with the same token, with a read-only exchanged token
        // (cached from earlier tests, so possibly no new exchange).
        const read = await client.callTool({
          name: "todos_list",
          arguments: {},
        });
        expect(read.isError).toBeFalsy();
        expect(exchangedScopes.slice(1)).not.toContain("todos:write");
      } finally {
        await client.close();
      }
    });

    it("asks the bulk-write guard before a write, and answers its refusal without calling the API", async () => {
      const client = await connect(
        { pin: "2026-07-28" },
        "openid nexus:read todos:write",
      );
      try {
        nextBulk = {
          kind: "result",
          outcome: "APPROVAL_NEEDED",
          result: {
            isError: true,
            content: [{ type: "text", text: "Approval needed: too many" }],
          },
        };
        const refused = await client.callTool(create);
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("too many");
        expect(apiCalls).toEqual([]);
        expect(activity).toContainEqual(
          expect.objectContaining({
            tool: "todos_create",
            outcome: "APPROVAL_NEEDED",
          }),
        );

        // Approved: the call runs as the client sent it.
        nextBulk = { kind: "proceed" };
        const run = await client.callTool(create);
        expect(run.isError).toBeFalsy();
        expect(apiCalls).toHaveLength(1);
        // Reads never go through the guard.
        bulkCalls.length = 0;
        await client.callTool({ name: "todos_list", arguments: {} });
        expect(bulkCalls).toEqual([]);
      } finally {
        await client.close();
      }
    });

    it("never asks for todos:write on a read tool", async () => {
      const client = await connect();
      try {
        const result = await client.callTool({
          name: "todos_list",
          arguments: {},
        });
        expect(result.isError).toBeFalsy();
        expect(exchangedScopes).not.toContain("todos:write");
        expect(responses.every((r) => r.status !== 403)).toBe(true);
      } finally {
        await client.close();
      }
    });
  });

  describe("Connected AI page decisions", () => {
    const create = {
      name: "todos_create",
      arguments: { title: "Call the landlord" },
    };

    it("never challenges for a permission the user switched off, and says so", async () => {
      access.denied.set("todos:write", {
        outcome: "SWITCHED_OFF",
        message: "switched off by the user",
      });
      // Read-only token: without the switch this would be a 403 step-up.
      const client = await connect();
      try {
        const result = await client.callTool(create);
        expect(result.isError).toBe(true);
        expect((result.content as Array<{ text: string }>)[0]!.text).toBe(
          "switched off by the user",
        );
        expect(responses.every((r) => r.status !== 403)).toBe(true);
        expect(apiCalls).toEqual([]);
        expect(exchangedScopes).toEqual([]);
      } finally {
        await client.close();
      }
      expect(activity).toEqual([
        expect.objectContaining({
          tool: "todos_create",
          outcome: "SWITCHED_OFF",
        }),
      ]);
    });

    it("refuses even a token that carries the scope (Keycloak re-granted it)", async () => {
      access.denied.set("todos:write", {
        outcome: "SWITCHED_OFF",
        message: "switched off by the user",
      });
      const client = await connect(
        { pin: "2026-07-28" },
        "openid nexus:read todos:write",
      );
      try {
        const result = await client.callTool(create);
        expect(result.isError).toBe(true);
        expect(apiCalls).toEqual([]);
      } finally {
        await client.close();
      }
    });

    it("logs every call with its outcome and status, never its arguments", async () => {
      const client = await connect({ pin: "2026-07-28" }, "openid nexus:read");
      try {
        await client.callTool({
          name: "todos_list",
          arguments: { day: "2026-10-04" },
        });
        await client.callTool({ name: "todos_get", arguments: { id: "../x" } });
        await client.callTool({ name: "todos_list", arguments: { nope: 1 } });
        await expect(client.callTool(create)).rejects.toThrow();
      } finally {
        await client.close();
      }
      expect(activity).toEqual([
        {
          userId: "sub-alice",
          clientId: expect.any(String),
          tool: "todos_list",
          outcome: "OK",
          status: 200,
        },
        {
          userId: "sub-alice",
          clientId: expect.any(String),
          tool: "todos_get",
          outcome: "INVALID_INPUT",
        },
        {
          userId: "sub-alice",
          clientId: expect.any(String),
          tool: "todos_list",
          outcome: "INVALID_INPUT",
        },
        {
          userId: "sub-alice",
          clientId: expect.any(String),
          tool: "todos_create",
          outcome: "PERMISSION_MISSING",
        },
      ]);
      expect(JSON.stringify(activity)).not.toMatch(/2026-10-04|landlord|nope/);
    });
  });

  describe("sensitive tools", () => {
    const remove = { name: "todos_delete", arguments: { id: ID } };
    const writeScope = "openid nexus:read todos:write";

    it("asks for approval and answers the model while it waits", async () => {
      nextGate = {
        kind: "result",
        outcome: "APPROVAL_NEEDED",
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Approval needed at https://nexus.test/ai/approvals/a-1",
            },
          ],
        },
      };
      const client = await connect({ pin: "2026-07-28" }, writeScope);
      try {
        const result = await client.callTool(remove);
        expect(result.isError).toBe(true);
        expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(
          /Approval needed/,
        );
      } finally {
        await client.close();
      }
      expect(apiCalls).toEqual([]);
      expect(approvalCalls).toEqual([
        {
          args: { id: ID },
          options: expect.objectContaining({
            urlElicitation: false,
            retried: false,
          }),
        },
      ]);
      // A sensitive tool has its own approval; the bulk-write guard never sees it.
      expect(bulkCalls).toEqual([]);
      expect(activity).toEqual([
        expect.objectContaining({
          tool: "todos_delete",
          outcome: "APPROVAL_NEEDED",
        }),
      ]);
    });

    it("runs an approved call with the stored arguments, not the new request's", async () => {
      const STORED = "0b6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
      nextGate = { kind: "run", args: { id: STORED } };
      const client = await connect({ pin: "2026-07-28" }, writeScope);
      try {
        const result = await client.callTool(remove);
        expect(result.isError).toBeFalsy();
      } finally {
        await client.close();
      }
      expect(apiCalls).toEqual([
        `DELETE https://nexus.test/api/todos/${STORED} Bearer eyJhb`,
      ]);
    });

    it("never reaches the approval step when the page refuses the connection", async () => {
      access.denied.set("todos:write", {
        outcome: "BLOCKED",
        message: "disconnected",
      });
      const client = await connect({ pin: "2026-07-28" }, writeScope);
      try {
        const result = await client.callTool(remove);
        expect(result.isError).toBe(true);
      } finally {
        await client.close();
      }
      expect(approvalCalls).toEqual([]);
      expect(apiCalls).toEqual([]);
    });
  });
});
