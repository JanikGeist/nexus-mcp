import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request = require("supertest");
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { GateModule } from "../src/gate/gate.module";
import { SIGNING_KEYS } from "../src/auth/token-verifier";
import { ToolRegistry } from "../src/tools/tool-registry";
import { todosSpec } from "./fixtures/todos-openapi";

describe("mcp-gate (e2e)", () => {
  let app: INestApplication;
  let sign: (claims: Record<string, unknown>, aud?: string) => Promise<string>;

  beforeAll(async () => {
    process.env["MCP_SPEC_SOURCES"] =
      "todos=http://nexus-todos:3000/openapi.json";
    process.env["MCP_CLIENT_SECRET"] = "unused-by-the-gate";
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
      .compile();
    app = moduleRef.createNestApplication();
    app.get(ToolRegistry).fetchFn = async () =>
      new Response(JSON.stringify(todosSpec()));
    await app.init();
  });

  afterAll(async () => {
    delete process.env["MCP_SPEC_SOURCES"];
    delete process.env["MCP_CLIENT_SECRET"];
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

  it("fails closed while the route map could not be loaded", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [GateModule] })
      .overrideProvider(SIGNING_KEYS)
      .useValue(app.get(SIGNING_KEYS))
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

  it("serves /health", async () => {
    await request(app.getHttpServer())
      .get("/health")
      .expect(200, { status: "ok" });
  });
});
