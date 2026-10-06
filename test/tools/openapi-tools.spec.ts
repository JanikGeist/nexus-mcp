import {
  buildApiOperations,
  buildApiTools,
} from "../../src/tools/openapi-tools";
import { todosSpec } from "../fixtures/todos-openapi";

const source = {
  name: "todos",
  specUrl: new URL("http://nexus-todos:3000/openapi.json"),
  basePath: "/api/todos",
};

describe("buildApiTools", () => {
  it("turns the @McpTool GET operations into tools on the configured base path", () => {
    const problems: string[] = [];
    const tools = buildApiTools(source, todosSpec(), problems);

    expect(tools.map((t) => [t.name, t.pathTemplate, t.scope])).toEqual([
      ["todos.list", "/api/todos", "nexus:read"],
      ["todos.get", "/api/todos/{id}", "nexus:read"],
      ["todos.labels", "/api/todos/labels", "nexus:read"],
    ]);
    expect(problems).toEqual([
      "todos: POST /api/todos skipped: only GET operations are tools so far",
    ]);

    const list = tools[0]!;
    expect(list.inputSchema).toEqual({
      type: "object",
      properties: {
        day: { type: "string" },
        status: { type: "string", enum: ["OPEN", "DONE"] },
        priority: { type: "number", minimum: 1, maximum: 4 },
      },
      required: [],
      additionalProperties: false,
    });
    expect(list.queryParams).toEqual(["day", "status", "priority"]);
    expect(tools[1]!.inputSchema.properties["id"]).toEqual({
      type: "string",
      format: "uuid",
      minLength: 1,
    });
    expect(tools[1]!.inputSchema.required).toEqual(["id"]);
  });

  it.each([
    [
      "an unsafe path",
      "/../admin",
      { name: "x", description: "d" },
      undefined,
      /unsafe path/,
    ],
    [
      "a double slash",
      "//evil.example/x",
      { name: "x", description: "d" },
      undefined,
      /unsafe path/,
    ],
    [
      "a scope of another service",
      "/x",
      { name: "x", description: "d", scope: "files:read" },
      undefined,
      /neither nexus:read nor todos:\*/,
    ],
    [
      "an invalid name",
      "/x",
      { name: "X Y", description: "d" },
      undefined,
      /invalid x-mcp name/,
    ],
    [
      "no description",
      "/x",
      { name: "x", description: " " },
      undefined,
      /description missing/,
    ],
    [
      "an unconstrained path param",
      "/{id}",
      { name: "x", description: "d" },
      [{ name: "id", in: "path", schema: { type: "string" } }],
      /has no format, pattern or enum/,
    ],
    [
      "an undescribed path param",
      "/{id}",
      { name: "x", description: "d" },
      [],
      /is not described/,
    ],
    [
      "an object parameter",
      "/x",
      { name: "x", description: "d" },
      [{ name: "filter", in: "query", schema: { type: "object" } }],
      /unsupported schema/,
    ],
  ])(
    "skips an operation with %s",
    (_label, path, extension, parameters, reason) => {
      const problems: string[] = [];
      const doc = {
        paths: { [path]: { get: { parameters, "x-mcp": extension } } },
      };
      expect(buildApiTools(source, doc, problems)).toEqual([]);
      expect(problems.join("\n")).toMatch(reason);
    },
  );

  it("accepts a stricter scope of its own service", () => {
    const doc = {
      paths: {
        "/x": {
          get: {
            "x-mcp": { name: "x", description: "d", scope: "todos:sensitive" },
          },
        },
      },
    };
    expect(buildApiTools(source, doc, [])[0]?.scope).toBe("todos:sensitive");
  });

  describe("buildApiOperations", () => {
    it("includes opted-in write operations with their own scope", () => {
      const ops = buildApiOperations(source, todosSpec(), []);
      expect(ops.map((o) => [o.method, o.pathTemplate, o.scope])).toEqual([
        ["GET", "/api/todos", "nexus:read"],
        ["POST", "/api/todos", "todos:write"],
        ["GET", "/api/todos/{id}", "nexus:read"],
        ["GET", "/api/todos/labels", "nexus:read"],
      ]);
    });

    it.each([
      ["without a scope", {}],
      ["with the read scope", { scope: "nexus:read" }],
    ])("refuses a write operation %s", (_label, scope) => {
      const problems: string[] = [];
      const doc = {
        paths: {
          "/x": {
            post: { "x-mcp": { name: "x", description: "d", ...scope } },
          },
        },
      };
      expect(buildApiOperations(source, doc, problems)).toEqual([]);
      expect(problems.join()).toMatch(/is neither nexus:read nor todos:\*/);
    });
  });
});
