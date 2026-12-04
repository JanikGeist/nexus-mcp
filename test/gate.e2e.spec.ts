import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import request = require("supertest");
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { GateModule } from "../src/gate/gate.module";
import { SIGNING_KEYS } from "../src/auth/token-verifier";
import { ToolRegistry } from "../src/tools/tool-registry";
import { todosSpec } from "./fixtures/todos-openapi";
import { mealsPlanSpec } from "./fixtures/meals-openapi";
import { GateApprovals } from "../src/gate/gate-approvals";
import { configureGate } from "../src/gate/gate.setup";
import { requestFingerprint } from "../src/approvals/request-fingerprint";
import { ApiToolRunner, buildUrl } from "../src/tools/api-tool-runner";
import { buildApiTools } from "../src/tools/openapi-tools";
import { loadMcpConfig } from "../src/config/mcp-config";

const TODO = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";

/** Approvals nexus-mcp claimed: user -> fingerprints the gate may let through once. */
class FakeApprovals {
  claimed = new Map<string, string[]>();
  asked: Array<{ userId: string; hash: string }> = [];
  down = false;
  readable = true;
  async check(): Promise<boolean> {
    return this.readable;
  }
  async consume(userId: string, hash: string): Promise<boolean> {
    this.asked.push({ userId, hash });
    if (this.down) throw new Error("connect ECONNREFUSED");
    const hashes = this.claimed.get(userId) ?? [];
    const i = hashes.indexOf(hash);
    if (i < 0) return false;
    hashes.splice(i, 1);
    return true;
  }
}

describe("mcp-gate (e2e)", () => {
  let app: INestApplication;
  const approvals = new FakeApprovals();
  let sign: (claims: Record<string, unknown>, aud?: string) => Promise<string>;

  beforeAll(async () => {
    process.env["MCP_SPEC_SOURCES"] =
      "todos=http://nexus-todos:3000/openapi.json";
    const { privateKey, publicKey } = await generateKeyPair("RS256", {
      extractable: true,
    });
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
    sign = (claims, aud = "nexus-api") =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuer("https://auth.nexus.test/realms/nexus")
        .setAudience(aud)
        .setSubject("sub-alice")
        .setExpirationTime("5m")
        .sign(privateKey);

    const moduleRef = await Test.createTestingModule({ imports: [GateModule] })
      .overrideProvider(SIGNING_KEYS)
      .useValue(createLocalJWKSet({ keys: [jwk] }))
      .overrideProvider(GateApprovals)
      .useValue(approvals)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    configureGate(app as NestExpressApplication);
    app.get(ToolRegistry).fetchFn = async () =>
      new Response(JSON.stringify(todosSpec()));
    await app.init();
  });

  afterAll(async () => {
    delete process.env["MCP_SPEC_SOURCES"];
    await app.close();
  });

  const forward = (token: string | undefined, method: string, uri: string) => {
    const r = request(app.getHttpServer())
      .get("/verify")
      .set("X-Forwarded-Method", method)
      .set("X-Forwarded-Uri", uri)
      .set("X-Forwarded-Host", "nexus.test");
    return token ? r.set("Authorization", `Bearer ${token}`) : r;
  };
  const exchanged = () =>
    sign({
      azp: "https://mcp.nexus.test/mcp",
      scope: "profile email nexus:read",
    });

  it("lets an opted-in tool call through", async () => {
    await forward(await exchanged(), "GET", "/api/todos?day=2026-10-04").expect(
      200,
    );
  });

  it("stops a non-tool route, a traversal and a write without scope with 403", async () => {
    const token = await exchanged();
    await forward(
      token,
      "DELETE",
      "/api/todos/3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f",
    ).expect(403);
    await forward(token, "GET", "/api/todos/..%2Fuser/admin").expect(403);
    await forward(token, "POST", "/api/todos").expect(403);
  });

  it("answers 401 for no token, a token for another audience and an unsigned token", async () => {
    const denied = await forward(undefined, "GET", "/api/todos")
      .expect(401)
      .expect("Content-Type", /^application\/problem\+json/);
    expect(denied.body).toEqual({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
      detail: "The access token is missing or invalid",
    });
    await forward(
      await sign(
        { azp: "https://mcp.nexus.test/mcp", scope: "nexus:read" },
        "https://mcp.nexus.test/mcp",
      ),
      "GET",
      "/api/todos",
    ).expect(401);
    await forward(
      "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.",
      "GET",
      "/api/todos",
    ).expect(401);
  });

  describe("sensitive tools (TKT-130)", () => {
    const writer = () =>
      sign({
        azp: "https://mcp.nexus.test/mcp",
        scope: "nexus:read todos:write",
      });
    const deleteUri = `/api/todos/${TODO}`;

    beforeEach(() => {
      approvals.claimed.clear();
      approvals.asked = [];
      approvals.down = false;
    });

    it("refuses a sensitive call nexus-mcp claimed no approval for", async () => {
      const res = await forward(await writer(), "DELETE", deleteUri).expect(
        403,
      );
      expect(res.body.detail).toBe(
        "This action needs the user's approval for exactly this request, and there is none (left)",
      );
      expect(approvals.asked).toEqual([
        {
          userId: "sub-alice",
          hash: requestFingerprint("DELETE", deleteUri, undefined),
        },
      ]);
    });

    it("lets the approved request through exactly once", async () => {
      approvals.claimed.set("sub-alice", [
        requestFingerprint("DELETE", deleteUri, undefined),
      ]);
      await forward(await writer(), "DELETE", deleteUri).expect(200);
      await forward(await writer(), "DELETE", deleteUri).expect(403);
    });

    it("binds the approval to the forwarded body too", async () => {
      approvals.claimed.set("sub-alice", [
        requestFingerprint("DELETE", deleteUri, '{"a":1}'),
      ]);
      // Same method and URI, another body: refused.
      await forward(await writer(), "DELETE", deleteUri)
        .set("Content-Type", "application/json")
        .send('{"a":2}')
        .expect(403);
      await forward(await writer(), "DELETE", deleteUri)
        .set("Content-Type", "application/json")
        .send('{"a":1}')
        .expect(200);
    });

    it("never asks for an approval of another user's request", async () => {
      approvals.claimed.set("sub-bob", [
        requestFingerprint("DELETE", deleteUri, undefined),
      ]);
      await forward(await writer(), "DELETE", deleteUri).expect(403);
    });

    it("fails closed when the approvals can't be read", async () => {
      approvals.down = true;
      approvals.claimed.set("sub-alice", [
        requestFingerprint("DELETE", deleteUri, undefined),
      ]);
      await forward(await writer(), "DELETE", deleteUri).expect(403);
    });

    it("agrees with nexus-mcp's fingerprint for a request with a query and an encoded query value", async () => {
      // A sensitive tool with a string path value and query parameters, which
      // today's tools don't have: claimed as the runner fingerprints it,
      // forwarded as the runner sends it. (An encoded *path* is refused before
      // any approval is looked at, by design; the query is hashed as sent.)
      const spec = todosSpec() as {
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      spec.paths["/archive/{name}"] = {
        delete: {
          parameters: [
            {
              name: "name",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^[a-z-]+$" },
            },
            { name: "force", in: "query", schema: { type: "boolean" } },
            { name: "note", in: "query", schema: { type: "string" } },
          ],
          "x-mcp": {
            name: "archive_delete",
            description: "Deletes an archive.",
            scope: "todos:write",
            sensitive: true,
            preview: { path: "/api/todos/archive/{name}", title: "name" },
          },
        },
      };
      const source = {
        name: "todos",
        specUrl: new URL("http://nexus-todos:3000/openapi.json"),
        basePath: "/api/todos",
      };
      const tool = buildApiTools(source, spec, []).find(
        (t) => t.name === "todos_archive_delete",
      )!;
      const args = { name: "old-stuff", force: true, note: "a b&c" };
      const runner = new ApiToolRunner(
        loadMcpConfig({ ...process.env, MCP_CLIENT_SECRET: "s" }),
        {} as never,
      );
      const url = buildUrl(new URL("https://nexus.test"), tool, args);
      approvals.claimed.set("sub-alice", [runner.fingerprint(tool, args)!]);

      const moduleRef = await Test.createTestingModule({
        imports: [GateModule],
      })
        .overrideProvider(SIGNING_KEYS)
        .useValue(app.get(SIGNING_KEYS))
        .overrideProvider(GateApprovals)
        .useValue(approvals)
        .compile();
      const other = moduleRef.createNestApplication();
      other.get(ToolRegistry).fetchFn = async () =>
        new Response(JSON.stringify(spec));
      await other.init();
      try {
        expect(`${url.pathname}${url.search}`).toBe(
          "/api/todos/archive/old-stuff?force=true&note=a+b%26c",
        );
        await request(other.getHttpServer())
          .get("/verify")
          .set("Authorization", `Bearer ${await writer()}`)
          .set("X-Forwarded-Method", "DELETE")
          .set("X-Forwarded-Uri", `${url.pathname}${url.search}`)
          .set("X-Forwarded-Host", "nexus.test")
          .expect(200);
      } finally {
        await other.close();
      }
    });

    it("lets the approved meals_plan_clear request through, and its preview, with a date path parameter", async () => {
      const sources = process.env["MCP_SPEC_SOURCES"];
      process.env["MCP_SPEC_SOURCES"] =
        "meals=http://nexus-meals:3000/openapi.json";
      const moduleRef = await Test.createTestingModule({
        imports: [GateModule],
      })
        .overrideProvider(SIGNING_KEYS)
        .useValue(app.get(SIGNING_KEYS))
        .overrideProvider(GateApprovals)
        .useValue(approvals)
        .compile();
      const other = moduleRef.createNestApplication();
      other.get(ToolRegistry).fetchFn = async () =>
        new Response(JSON.stringify(mealsPlanSpec()));
      await other.init();
      process.env["MCP_SPEC_SOURCES"] = sources;
      const token = await sign({
        azp: "https://mcp.nexus.test/mcp",
        scope: "nexus:read meals:write",
      });
      const go = (method: string, uri: string) =>
        request(other.getHttpServer())
          .get("/verify")
          .set("Authorization", `Bearer ${token}`)
          .set("X-Forwarded-Method", method)
          .set("X-Forwarded-Uri", uri)
          .set("X-Forwarded-Host", "nexus.test");
      const clear = "/api/meals/plan/days/2026-11-30/entries";
      try {
        await go("GET", "/api/meals/plan/days/2026-11-30").expect(200);
        await go("DELETE", clear).expect(403); // no approval
        approvals.claimed.set("sub-alice", [
          requestFingerprint("DELETE", clear, undefined),
        ]);
        await go("DELETE", clear).expect(200);
        await go("DELETE", clear).expect(403); // once
        await go("GET", "/api/meals/plan/days/2026-13-45").expect(403);
        await go("GET", "/api/meals/plan/days/2026-11-30%2F..").expect(403);
      } finally {
        await other.close();
      }
    });

    it("needs no approval for a tool that isn't sensitive", async () => {
      await forward(
        await writer(),
        "POST",
        `/api/todos/${TODO}/complete`,
      ).expect(200);
      expect(approvals.asked).toEqual([]);
    });

    it("refuses a DELETE nexus-mcp wouldn't offer (not marked sensitive)", async () => {
      const spec = todosSpec() as {
        paths: Record<string, Record<string, { "x-mcp"?: object }>>;
      };
      const op = spec.paths["/{id}"]!["delete"]!;
      op["x-mcp"] = { name: "delete", description: "d", scope: "todos:write" };
      const moduleRef = await Test.createTestingModule({
        imports: [GateModule],
      })
        .overrideProvider(SIGNING_KEYS)
        .useValue(app.get(SIGNING_KEYS))
        .overrideProvider(GateApprovals)
        .useValue(approvals)
        .compile();
      const other = moduleRef.createNestApplication();
      other.get(ToolRegistry).fetchFn = async () =>
        new Response(JSON.stringify(spec));
      await other.init();
      try {
        await request(other.getHttpServer())
          .get("/verify")
          .set("Authorization", `Bearer ${await writer()}`)
          .set("X-Forwarded-Method", "DELETE")
          .set("X-Forwarded-Uri", deleteUri)
          .set("X-Forwarded-Host", "nexus.test")
          .expect(403);
        expect(approvals.asked).toEqual([]);
      } finally {
        await other.close();
      }
    });
  });

  it("fails closed while the route map could not be loaded", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [GateModule] })
      .overrideProvider(SIGNING_KEYS)
      .useValue(app.get(SIGNING_KEYS))
      .overrideProvider(GateApprovals)
      .useValue(approvals)
      .compile();
    const cold = moduleRef.createNestApplication();
    cold.get(ToolRegistry).fetchFn = async () =>
      new Response("down", { status: 503 });
    await cold.init();
    try {
      await request(cold.getHttpServer())
        .get("/verify")
        .set("Authorization", `Bearer ${await exchanged()}`)
        .set("X-Forwarded-Method", "GET")
        .set("X-Forwarded-Uri", "/api/todos")
        .set("X-Forwarded-Host", "nexus.test")
        .expect(403);
    } finally {
      await cold.close();
    }
  });

  it("refuses only the calls under a source that isn't loaded, and lets them through once a retry loads it", async () => {
    const sources = process.env["MCP_SPEC_SOURCES"];
    process.env["MCP_SPEC_SOURCES"] =
      "todos=http://nexus-todos:3000/openapi.json,meals=http://nexus-meals:3000/openapi.json";
    const moduleRef = await Test.createTestingModule({ imports: [GateModule] })
      .overrideProvider(SIGNING_KEYS)
      .useValue(app.get(SIGNING_KEYS))
      .overrideProvider(GateApprovals)
      .useValue(approvals)
      .compile();
    process.env["MCP_SPEC_SOURCES"] = sources;
    const partial = moduleRef.createNestApplication();
    const registry = partial.get(ToolRegistry);
    let mealsUp = false;
    registry.retryDelaysMs = [20];
    registry.fetchFn = async (input) =>
      String(input).includes("nexus-meals") && !mealsUp
        ? new Response("down", { status: 503 })
        : new Response(JSON.stringify(todosSpec()));
    await partial.init();
    const token = await exchanged();
    const call = (uri: string) =>
      request(partial.getHttpServer())
        .get("/verify")
        .set("Authorization", `Bearer ${token}`)
        .set("X-Forwarded-Method", "GET")
        .set("X-Forwarded-Uri", uri)
        .set("X-Forwarded-Host", "nexus.test");
    try {
      await call("/api/todos?day=2026-10-04").expect(200);
      await call(`/api/todos/${TODO}`).expect(200);
      await call("/api/meals").expect(403);
      await call(`/api/meals/${TODO}`).expect(403);
      await call(`/API/Meals/${TODO}`).expect(403);

      mealsUp = true;
      for (let i = 0; i < 50 && !registry.loaded("meals"); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(registry.loaded("meals")).toBe(true);
      await call(`/api/meals/${TODO}`).expect(200);
    } finally {
      await partial.close();
    }
  });

  it("serves /health, 503 while the approvals can't be read", async () => {
    await request(app.getHttpServer())
      .get("/health")
      .expect(200, { status: "ok" });
    approvals.readable = false;
    try {
      await request(app.getHttpServer())
        .get("/health")
        .expect(503, { status: "approvals unavailable" });
    } finally {
      approvals.readable = true;
    }
  });
});
