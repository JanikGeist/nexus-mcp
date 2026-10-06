import { loadMcpConfig } from "../../src/config/mcp-config";
import {
  InvalidTokenError,
  TokenVerifier,
  identityOf,
} from "../../src/auth/token-verifier";
import { CLAUDE_CLIENT, RESOURCE, realmKeys } from "../support/tokens";

describe("TokenVerifier", () => {
  let realm: Awaited<ReturnType<typeof realmKeys>>;
  let verifier: TokenVerifier;

  beforeAll(async () => {
    realm = await realmKeys();
    verifier = new TokenVerifier(loadMcpConfig(), realm.keys);
  });

  const rejects = async (token: string, message: RegExp) => {
    const result = verifier.verify(token);
    await expect(result).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(result).rejects.toThrow(message);
  };

  it("accepts a realm access token for this resource and maps it to AuthInfo", async () => {
    const token = await realm.sign();
    const auth = await verifier.verify(token);

    expect(auth.token).toBe(token);
    expect(auth.clientId).toBe(CLAUDE_CLIENT);
    expect(auth.scopes).toEqual(["openid", "nexus:read"]);
    expect(auth.resource?.href).toBe(RESOURCE);
    expect(auth.resourceMetadataUrl).toBe(
      "https://mcp.nexus.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(identityOf(auth)).toEqual({
      userId: "sub-alice",
      username: "alice",
    });
  });

  it("accepts an audience list that contains the resource", async () => {
    await expect(
      verifier.verify(
        await realm.sign({ aud: ["https://other.example", RESOURCE] }),
      ),
    ).resolves.toMatchObject({ clientId: CLAUDE_CLIENT });
  });

  it("rejects a token for another audience", async () => {
    await rejects(await realm.sign({ aud: "oauth2-proxy" }), /aud claim/);
  });

  it("rejects a token from another issuer", async () => {
    await rejects(
      await realm.sign({ iss: "https://evil.example/realms/nexus" }),
      /iss claim/,
    );
  });

  it("rejects an expired token", async () => {
    await rejects(
      await realm.sign({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 }),
      /expired/,
    );
  });

  it("rejects a token signed with an unknown key", async () => {
    await rejects(await realm.sign({}, { key: realm.otherKey }), /signature/);
  });

  it("rejects ID tokens", async () => {
    await rejects(await realm.sign({ typ: "ID" }), /not an access token/);
  });

  it.each(["oauth2-proxy", "home-assistant", "nexus-user-admin"])(
    "rejects tokens of the first-party client %s even with the right audience",
    async (azp) => {
      await rejects(await realm.sign({ azp }), /may not use this server/);
    },
  );

  it("rejects garbage", async () => {
    await rejects("not-a-jwt", /malformed/);
  });
});
