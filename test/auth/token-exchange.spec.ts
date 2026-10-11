import type { AuthInfo } from "@modelcontextprotocol/server";
import { SignJWT } from "jose";
import { loadMcpConfig } from "../../src/config/mcp-config";
import {
  ScopeNotGrantedError,
  TokenExchangeError,
  TokenExchanger,
  exchangeScope,
} from "../../src/auth/token-exchange";

const config = loadMcpConfig({
  ...process.env,
  MCP_SPEC_SOURCES: "todos=http://x/o.json",
  MCP_CLIENT_SECRET: "mcp-secret",
  MCP_EXCHANGES_PER_MINUTE: "2",
});
const auth: AuthInfo = {
  token: "client-token",
  clientId: "https://claude.ai/meta",
  scopes: ["openid", "nexus:read", "offline_access"],
  extra: { identity: { userId: "sub-1", username: "alice" } },
};
const unsigned = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode("k".repeat(32)));

describe("exchangeScope", () => {
  const scopes = [
    "nexus:read",
    "todos:write",
    "todos:sensitive",
    "meals:write",
  ];
  const subjects = [
    [],
    ["nexus:read"],
    ["nexus:read", "todos:write"],
    ["openid", "profile"],
  ];

  it("never returns a scope the subject token doesn't carry (all combinations)", () => {
    for (const required of scopes) {
      for (const subject of subjects) {
        for (const disabled of [new Set<string>(), new Set([required])]) {
          let result: string | undefined;
          try {
            result = exchangeScope(required, subject, disabled);
          } catch (err) {
            expect(err).toBeInstanceOf(ScopeNotGrantedError);
            continue;
          }
          expect(result).toBe(required);
          expect(subject).toContain(result);
          expect(disabled.has(result)).toBe(false);
        }
      }
    }
  });

  it("refuses to turn nexus:read into a write scope", () => {
    expect(() =>
      exchangeScope("todos:write", ["nexus:read", "offline_access"]),
    ).toThrow(ScopeNotGrantedError);
  });
});

describe("TokenExchanger", () => {
  let exchanger: TokenExchanger;
  let fetchFn: jest.Mock;
  let now: number;

  const keycloakAnswers = async (
    claims: Record<string, unknown>,
    status = 200,
  ) =>
    new Response(
      JSON.stringify({ access_token: await unsigned(claims), expires_in: 300 }),
      { status },
    );

  beforeEach(() => {
    now = 1_000_000;
    fetchFn = jest.fn();
    exchanger = new TokenExchanger(config);
    exchanger.fetchFn = fetchFn;
    exchanger.now = () => now;
  });

  it("sends an RFC 8693 exchange for the API audience and caches the result", async () => {
    fetchFn.mockImplementation(() =>
      keycloakAnswers({
        sub: "sub-1",
        aud: "nexus-api",
        scope: "openid nexus:read",
      }),
    );
    const token = await exchanger.tokenFor(auth, "nexus:read");

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://auth.nexus.test/realms/nexus/protocol/openid-connect/token",
    );
    const body = init.body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      client_id: "https://mcp.nexus.test/mcp",
      client_secret: "mcp-secret",
      subject_token: "client-token",
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      audience: "nexus-vacations",
      scope: "nexus:read",
    });
    // nexus-vacations exchanges it again for its calls to nexus-sharing (TKT-125).
    expect(body.getAll("audience")).toEqual(["nexus-api", "nexus-vacations"]);

    expect(await exchanger.tokenFor(auth, "nexus:read")).toBe(token);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    now += 271_000; // inside the 30 s margin before expiry: exchange again
    await exchanger.tokenFor(auth, "nexus:read");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("accepts the API and the delegating services as audiences", async () => {
    fetchFn.mockImplementation(() =>
      keycloakAnswers({
        sub: "sub-1",
        aud: ["nexus-vacations", "nexus-api"],
        scope: "nexus:read",
      }),
    );
    await expect(exchanger.tokenFor(auth, "nexus:read")).resolves.toEqual(
      expect.any(String),
    );
  });

  it("does not ask Keycloak for a scope the client wasn't granted", async () => {
    await expect(
      exchanger.tokenFor(auth, "todos:write"),
    ).rejects.toBeInstanceOf(ScopeNotGrantedError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "another user",
      { sub: "sub-2", aud: "nexus-api", scope: "nexus:read" },
      /another user or audience/,
    ],
    [
      "another audience",
      { sub: "sub-1", aud: "https://mcp.nexus.test/mcp", scope: "nexus:read" },
      /another user or audience/,
    ],
    [
      "an audience beyond the API and the delegating services",
      { sub: "sub-1", aud: ["nexus-api", "nexus-user"], scope: "nexus:read" },
      /another user or audience/,
    ],
    [
      "a wider scope",
      { sub: "sub-1", aud: "nexus-api", scope: "nexus:read todos:write" },
      /wider scope/,
    ],
  ])("rejects a token for %s", async (_label, claims, message) => {
    fetchFn.mockImplementation(() => keycloakAnswers(claims));
    await expect(exchanger.tokenFor(auth, "nexus:read")).rejects.toThrow(
      message,
    );
  });

  it("reports Keycloak errors and limits exchanges per user", async () => {
    fetchFn.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "invalid_request" }), {
          status: 400,
        }),
    );
    await expect(exchanger.tokenFor(auth, "nexus:read")).rejects.toThrow(
      /token exchange failed \(400 invalid_request/,
    );
    await expect(exchanger.tokenFor(auth, "nexus:read")).rejects.toBeInstanceOf(
      TokenExchangeError,
    );
    await expect(exchanger.tokenFor(auth, "nexus:read")).rejects.toThrow(
      /too many token exchanges/,
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("evicts a user's cached tokens", async () => {
    fetchFn.mockImplementation(() =>
      keycloakAnswers({ sub: "sub-1", aud: "nexus-api", scope: "nexus:read" }),
    );
    await exchanger.tokenFor(auth, "nexus:read");
    exchanger.evict("sub-1", "https://claude.ai/meta");
    await exchanger.tokenFor(auth, "nexus:read");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
