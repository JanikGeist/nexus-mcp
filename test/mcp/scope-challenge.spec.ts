import type { AuthInfo } from "@modelcontextprotocol/server";
import { scopeChallenge, type ToolHooks } from "../../src/mcp/mcp-server";

const auth = (scopes: string[]) =>
  ({ token: "t", clientId: "c", scopes, extra: {} }) as AuthInfo;

const hooks = (off: string[] = []) =>
  ({
    switchedOff: async (scope: string) => off.includes(scope),
    record: jest.fn(),
  }) as unknown as ToolHooks;

async function challenge(
  scope: string,
  scopes: string[],
  h?: ToolHooks,
): Promise<{ scopes: string[] } | undefined> {
  return (await scopeChallenge(
    scope,
    "meals_plan_add",
    h,
  )({
    authInfo: auth(scopes),
  } as never)) as { scopes: string[] } | undefined;
}

describe("scopeChallenge", () => {
  it("asks for nothing when the token has the scope", async () => {
    expect(
      await challenge("todos:write", ["nexus:read", "todos:write"], hooks()),
    ).toBeUndefined();
  });

  it("names the missing scope, nexus:read and the write scopes the client already holds", async () => {
    expect(
      await challenge(
        "meals:write",
        ["openid", "nexus:read", "todos:write"],
        hooks(),
      ),
    ).toMatchObject({ scopes: ["meals:write", "nexus:read", "todos:write"] });
  });

  it("leaves out a held scope the user switched off", async () => {
    expect(
      await challenge(
        "meals:write",
        ["nexus:read", "todos:write", "vacations:write"],
        hooks(["todos:write"]),
      ),
    ).toMatchObject({
      scopes: ["meals:write", "nexus:read", "vacations:write"],
    });
  });

  it("asks for nothing at all for a scope the user switched off", async () => {
    expect(
      await challenge("meals:write", ["nexus:read"], hooks(["meals:write"])),
    ).toBeUndefined();
  });
});
