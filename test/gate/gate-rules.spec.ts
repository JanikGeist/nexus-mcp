import { decide } from "../../src/gate/gate-rules";
import { buildApiOperations } from "../../src/tools/openapi-tools";
import { todosSpec } from "../fixtures/todos-openapi";
import { mealsPlanSpec } from "../fixtures/meals-openapi";

const operations = buildApiOperations(
  {
    name: "todos",
    specUrl: new URL("http://x/openapi.json"),
    basePath: "/api/todos",
  },
  todosSpec(),
  [],
);
const expected = { clientId: "https://mcp.nexus.test/mcp", host: "nexus.test" };
const ID = "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f";
const read = { azp: expected.clientId, scope: "profile email nexus:read" };
const write = { azp: expected.clientId, scope: "profile email todos:write" };
const req = (method: string, uri: string, host = "nexus.test") => ({
  method,
  uri,
  host,
});

describe("mcp-gate rules", () => {
  it.each([
    ["the todo list", "GET", "/api/todos?day=2026-10-04&status=OPEN", read],
    ["one todo", "GET", `/api/todos/${ID}`, read],
    ["the labels", "GET", "/api/todos/labels", read],
    ["an opted-in write with its scope", "POST", "/api/todos", write],
    ["a PATCH of a todo with its scope", "PATCH", `/api/todos/${ID}`, write],
    // Sensitive: nexus-mcp only sends it after the user's approval.
    ["a DELETE of a todo with its scope", "DELETE", `/api/todos/${ID}`, write],
    [
      "completing a todo with its scope",
      "POST",
      `/api/todos/${ID}/complete`,
      write,
    ],
  ])("allows %s", (_label, method, uri, claims) => {
    expect(
      decide(req(method, uri), claims, operations, expected),
    ).toMatchObject({ allow: true });
  });

  it.each([
    // not opted in
    [
      "DELETE on a todo with the read scope",
      "DELETE",
      `/api/todos/${ID}`,
      read,
      /lacks scope todos:write/,
    ],
    [
      "DELETE on labels (not opted in)",
      "DELETE",
      "/api/todos/labels",
      write,
      /not an opted-in operation/,
    ],
    [
      "PUT on a todo (only PATCH is opted in)",
      "PUT",
      `/api/todos/${ID}`,
      write,
      /not an opted-in operation/,
    ],
    [
      "recurring todos",
      "GET",
      "/api/todos/recurring",
      read,
      /not an opted-in operation/,
    ],
    [
      "another service",
      "GET",
      "/api/user/me",
      read,
      /not an opted-in operation/,
    ],
    [
      "a non-uuid id",
      "GET",
      "/api/todos/123",
      read,
      /not an opted-in operation/,
    ],
    [
      "an id with a suffix",
      "GET",
      `/api/todos/${ID}/complete`,
      read,
      /not an opted-in operation/,
    ],
    // scope
    [
      "a write with only the read scope",
      "POST",
      "/api/todos",
      read,
      /lacks scope todos:write/,
    ],
    [
      "a read with only the write scope",
      "GET",
      "/api/todos",
      write,
      /lacks scope nexus:read/,
    ],
    // admin / internal
    ["an admin path", "GET", "/api/todos/admin", read, /admin and internal/],
    [
      "an internal path",
      "GET",
      "/api/todos/internal/x",
      read,
      /admin and internal/,
    ],
    [
      "an uppercase admin path",
      "GET",
      "/api/ADMIN",
      read,
      /admin and internal/,
    ],
    // traversal and encoding tricks
    [
      "encoded slash traversal",
      "GET",
      "/api/todos/..%2Fuser/admin",
      read,
      /encoded or unusual/,
    ],
    [
      "encoded dots",
      "GET",
      "/api/todos/%2e%2e/user",
      read,
      /encoded or unusual/,
    ],
    [
      "an encoded uuid",
      "GET",
      `/api/todos/${ID.replaceAll("-", "%2D")}`,
      read,
      /encoded or unusual/,
    ],
    ["a backslash", "GET", "/api/todos\\..\\user", read, /encoded or unusual/],
    ["a double slash", "GET", "//api/todos", read, /empty, '\.' or '\.\.'/],
    ["a trailing slash", "GET", "/api/todos/", read, /empty, '\.' or '\.\.'/],
    [
      "a dot segment",
      "GET",
      "/api/todos/./labels",
      read,
      /empty, '\.' or '\.\.'/,
    ],
    [
      "a dot-dot segment",
      "GET",
      "/api/todos/../todos/labels",
      read,
      /empty, '\.' or '\.\.'/,
    ],
    [
      "a different case",
      "GET",
      "/api/TODOS",
      read,
      /not an opted-in operation/,
    ],
    ["a matrix parameter", "GET", "/api/todos;x=1", read, /encoded or unusual/],
    [
      "an absolute URI",
      "GET",
      "http://evil.example/api/todos",
      read,
      /encoded or unusual/,
    ],
  ])("denies %s", (_label, method, uri, claims, reason) => {
    const decision = decide(req(method, uri), claims, operations, expected);
    expect(decision.allow).toBe(false);
    expect(!decision.allow && decision.reason).toMatch(reason);
  });

  it("denies tokens of other clients, other hosts and missing forward headers", () => {
    expect(
      decide(
        req("GET", "/api/todos"),
        { ...read, azp: "oauth2-proxy" },
        operations,
        expected,
      ),
    ).toMatchObject({
      allow: false,
      reason: "token was not issued to nexus-mcp",
    });
    expect(
      decide(
        req("GET", "/api/todos", "evil.example"),
        read,
        operations,
        expected,
      ),
    ).toMatchObject({
      allow: false,
      reason: "unexpected host",
    });
    expect(
      decide(
        { method: undefined, uri: "/api/todos", host: "nexus.test" },
        read,
        operations,
        expected,
      ).allow,
    ).toBe(false);
    expect(decide(req("GET", "/api/todos"), read, [], expected).allow).toBe(
      false,
    );
  });
});

describe("mcp-gate rules: date path parameters", () => {
  const meals = buildApiOperations(
    {
      name: "meals",
      specUrl: new URL("http://x/openapi.json"),
      basePath: "/api/meals",
    },
    mealsPlanSpec(),
    [],
  );
  const mealsWrite = {
    azp: expected.clientId,
    scope: "nexus:read meals:write",
  };

  it.each([
    ["GET", "/api/meals/plan/days/2026-11-30"],
    ["GET", "/api/meals/plan/days/2028-02-29"],
    ["DELETE", "/api/meals/plan/days/2026-11-30/entries"],
  ])("allows %s %s", (method, uri) => {
    expect(decide(req(method, uri), mealsWrite, meals, expected)).toMatchObject(
      { allow: true },
    );
  });

  it.each([
    "2026-13-45",
    "2026-02-30",
    "2027-02-29",
    "2026-11-3",
    "2026-1-30",
    "26-11-30",
    "2026-11-30/..",
    "2026-11-30T00:00:00Z",
    "%32026-11-30",
    "2026%2D11%2D30",
    "..",
    "../x",
    "x",
    "",
  ])("refuses the date %j", (date) => {
    for (const [method, uri] of [
      ["GET", `/api/meals/plan/days/${date}`],
      ["DELETE", `/api/meals/plan/days/${date}/entries`],
    ] as const) {
      expect(
        decide(req(method, uri), mealsWrite, meals, expected),
      ).toMatchObject({ allow: false });
    }
  });

  it("refuses other string formats", () => {
    const spec = mealsPlanSpec() as {
      paths: Record<
        string,
        Record<string, { parameters: Array<{ schema: { format: string } }> }>
      >;
    };
    spec.paths["/plan/days/{date}"]!["get"]!.parameters[0]!.schema.format =
      "date-time";
    const other = buildApiOperations(
      {
        name: "meals",
        specUrl: new URL("http://x/openapi.json"),
        basePath: "/api/meals",
      },
      spec,
      [],
    );
    expect(
      decide(
        req("GET", "/api/meals/plan/days/2026-11-30"),
        mealsWrite,
        other,
        expected,
      ),
    ).toMatchObject({ allow: false });
  });
});
