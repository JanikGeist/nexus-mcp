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
  it("turns the @McpTool operations into tools on the configured base path", () => {
    const problems: string[] = [];
    const tools = buildApiTools(source, todosSpec(), problems);

    expect(
      tools.map((t) => [t.name, t.method, t.pathTemplate, t.scope]),
    ).toEqual([
      ["todos.list", "GET", "/api/todos", "nexus:read"],
      ["todos.create", "POST", "/api/todos", "todos:write"],
      ["todos.get", "GET", "/api/todos/{id}", "nexus:read"],
      ["todos.update", "PATCH", "/api/todos/{id}", "todos:write"],
      ["todos.complete", "POST", "/api/todos/{id}/complete", "todos:write"],
      ["todos.labels", "GET", "/api/todos/labels", "nexus:read"],
    ]);
    expect(problems).toEqual([]);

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
    const get = tools.find((t) => t.name === "todos.get")!;
    expect(get.inputSchema.properties["id"]).toEqual({
      type: "string",
      format: "uuid",
      minLength: 1,
    });
    expect(get.inputSchema.required).toEqual(["id"]);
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

  it("turns a $ref request body into input fields next to the path parameters", () => {
    const tools = buildApiTools(source, todosSpec(), []);
    const create = tools.find((t) => t.name === "todos.create")!;
    expect(create.inputSchema).toEqual({
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 255 },
        dueDate: {
          type: "string",
          format: "date",
          description: "The day (YYYY-MM-DD).",
        },
        priority: { type: "integer", minimum: 1, maximum: 4 },
        labelIds: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", format: "uuid" },
        },
      },
      required: ["title"],
      additionalProperties: false,
    });
    expect(create.bodyParams).toEqual([
      "title",
      "dueDate",
      "priority",
      "labelIds",
    ]);

    const update = tools.find((t) => t.name === "todos.update")!;
    expect(update.pathParams).toEqual(["id"]);
    expect(update.bodyParams).toEqual(["title", "dueDate"]);
    expect(update.inputSchema.required).toEqual(["id"]);
    expect(update.inputSchema.properties["dueDate"]).toEqual({
      type: ["string", "null"],
      format: "date",
    });
  });

  it("derives the hints from the method unless x-mcp sets them", () => {
    const tools = buildApiTools(source, todosSpec(), []);
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.hints]));
    expect(hints["todos.list"]).toEqual({
      destructive: false,
      idempotent: true,
    });
    expect(hints["todos.create"]).toEqual({
      destructive: false,
      idempotent: false,
    });
    expect(hints["todos.update"]).toEqual({
      destructive: true,
      idempotent: true,
    });
    expect(hints["todos.complete"]).toEqual({
      destructive: false,
      idempotent: true,
    });
  });

  it.each([
    [
      "a sensitive operation",
      {
        post: {
          "x-mcp": {
            name: "x",
            description: "d",
            scope: "todos:write",
            sensitive: true,
          },
        },
      },
      /sensitive operations need approvals/,
    ],
    [
      "a DELETE operation",
      {
        delete: {
          "x-mcp": { name: "x", description: "d", scope: "todos:write" },
        },
      },
      /DELETE operations need approvals/,
    ],
  ])("lists %s as an operation but not as a tool", (_label, item, reason) => {
    const problems: string[] = [];
    const doc = { paths: { "/x": item } };
    expect(buildApiOperations(source, doc, [])).toHaveLength(1);
    expect(buildApiTools(source, doc, problems)).toEqual([]);
    expect(problems.join()).toMatch(reason);
  });

  it.each([
    [
      "a GET with a body",
      "get",
      {
        content: {
          "application/json": {
            schema: { type: "object", properties: { a: { type: "string" } } },
          },
        },
      },
      /GET operation with a request body/,
    ],
    [
      "a non-JSON body",
      "post",
      {
        content: {
          "multipart/form-data": { schema: { type: "object", properties: {} } },
        },
      },
      /not plain application\/json/,
    ],
    [
      "an unknown $ref",
      "post",
      {
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Nope" } },
        },
      },
      /not found/,
    ],
    [
      "a nested object field",
      "post",
      {
        content: {
          "application/json": {
            schema: { type: "object", properties: { a: { type: "object" } } },
          },
        },
      },
      /body field a has an unsupported schema/,
    ],
    [
      "a field clashing with a parameter",
      "post",
      {
        content: {
          "application/json": {
            schema: { type: "object", properties: { day: { type: "string" } } },
          },
        },
      },
      /clashes with a parameter/,
    ],
  ])("skips an operation with %s", (_label, method, requestBody, reason) => {
    const problems: string[] = [];
    const doc = {
      paths: {
        "/x": {
          [method]: {
            parameters: [
              { name: "day", in: "query", schema: { type: "string" } },
            ],
            requestBody,
            "x-mcp": {
              name: "x",
              description: "d",
              scope: method === "get" ? undefined : "todos:write",
            },
          },
        },
      },
    };
    expect(buildApiOperations(source, doc, problems)).toEqual([]);
    expect(problems.join()).toMatch(reason);
  });

  it("requires exactly a special scope a write operation declares", () => {
    const doc = {
      paths: {
        "/x": {
          post: {
            "x-mcp": { name: "x", description: "d", scope: "todos:special" },
          },
        },
      },
    };
    expect(buildApiTools(source, doc, [])[0]?.scope).toBe("todos:special");
  });

  describe("buildApiOperations", () => {
    it("includes opted-in write operations with their own scope", () => {
      const ops = buildApiOperations(source, todosSpec(), []);
      expect(ops.map((o) => [o.method, o.pathTemplate, o.scope])).toEqual([
        ["GET", "/api/todos", "nexus:read"],
        ["POST", "/api/todos", "todos:write"],
        ["GET", "/api/todos/{id}", "nexus:read"],
        ["PATCH", "/api/todos/{id}", "todos:write"],
        ["POST", "/api/todos/{id}/complete", "todos:write"],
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
