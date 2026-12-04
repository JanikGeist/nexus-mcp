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
      ["todos_list", "GET", "/api/todos", "nexus:read"],
      ["todos_create", "POST", "/api/todos", "todos:write"],
      ["todos_get", "GET", "/api/todos/{id}", "nexus:read"],
      ["todos_update", "PATCH", "/api/todos/{id}", "todos:write"],
      ["todos_delete", "DELETE", "/api/todos/{id}", "todos:write"],
      ["todos_complete", "POST", "/api/todos/{id}/complete", "todos:write"],
      ["todos_labels", "GET", "/api/todos/labels", "nexus:read"],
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
    const get = tools.find((t) => t.name === "todos_get")!;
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

  describe("defaults and examples", () => {
    const spec = (schema: Record<string, unknown>) => ({
      paths: {
        "/x": {
          get: {
            parameters: [{ name: "p", in: "query", schema }],
            "x-mcp": { name: "x", description: "d" },
          },
        },
      },
    });
    const prop = (schema: Record<string, unknown>) =>
      buildApiTools(source, spec(schema), [])[0]?.inputSchema.properties["p"];

    it("passes a scalar default and examples through", () => {
      expect(
        prop({ type: "string", enum: ["OPEN", "DONE"], default: "OPEN" }),
      ).toEqual({ type: "string", enum: ["OPEN", "DONE"], default: "OPEN" });
      expect(prop({ type: "integer", default: 50, examples: [1, 2] })).toEqual({
        type: "integer",
        default: 50,
        examples: [1, 2],
      });
      // OpenAPI 3.0's single `example` becomes `examples`.
      expect(prop({ type: "string", example: "2026-12-04" })).toEqual({
        type: "string",
        examples: ["2026-12-04"],
      });
    });

    it("drops a default or example that doesn't fit the declared type or is long", () => {
      expect(
        prop({ type: "integer", default: "50", examples: ["a", 1.5] }),
      ).toEqual({ type: "integer" });
      expect(prop({ type: "string", default: "x".repeat(101) })).toEqual({
        type: "string",
      });
      expect(prop({ type: "string", default: { a: 1 } })).toEqual({
        type: "string",
      });
    });

    it("keeps at most five examples", () => {
      expect(
        (
          prop({ type: "integer", examples: [1, 2, 3, 4, 5, 6, 7] }) as {
            examples: number[];
          }
        ).examples,
      ).toEqual([1, 2, 3, 4, 5]);
    });
  });

  it("names tools <source>_<name>, so a client's rewrite changes nothing", () => {
    const names = buildApiTools(source, todosSpec(), []).map((t) => t.name);
    expect(names.every((n) => /^todos_[a-z_]+$/.test(n))).toBe(true);
  });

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
    const create = tools.find((t) => t.name === "todos_create")!;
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

    const update = tools.find((t) => t.name === "todos_update")!;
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
    expect(hints["todos_list"]).toEqual({
      destructive: false,
      idempotent: true,
    });
    expect(hints["todos_create"]).toEqual({
      destructive: false,
      idempotent: false,
    });
    expect(hints["todos_update"]).toEqual({
      destructive: true,
      idempotent: true,
    });
    expect(hints["todos_complete"]).toEqual({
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
      /a sensitive operation needs a valid preview/,
    ],
    [
      "a DELETE operation that isn't sensitive",
      {
        delete: {
          "x-mcp": { name: "x", description: "d", scope: "todos:write" },
        },
      },
      /DELETE is only offered as a sensitive operation/,
    ],
  ])("lists %s as an operation but not as a tool", (_label, item, reason) => {
    const problems: string[] = [];
    const doc = { paths: { "/x": item } };
    expect(buildApiOperations(source, doc, [])).toHaveLength(1);
    expect(buildApiTools(source, doc, problems)).toEqual([]);
    expect(problems.join()).toMatch(reason);
  });

  describe("sensitive operations", () => {
    const doc = (preview: unknown) => ({
      paths: {
        "/{id}": {
          delete: {
            parameters: [
              {
                name: "id",
                in: "path",
                required: true,
                schema: { type: "string", format: "uuid" },
              },
            ],
            "x-mcp": {
              name: "delete",
              description: "Deletes a todo.",
              scope: "todos:write",
              sensitive: true,
              preview,
            },
          },
        },
      },
    });

    it("offers a sensitive DELETE with a valid preview as a tool", () => {
      const problems: string[] = [];
      const [tool] = buildApiTools(
        source,
        doc({ path: "/api/todos/{id}", title: "title", details: ["dueDate"] }),
        problems,
      );
      expect(problems).toEqual([]);
      expect(tool).toMatchObject({
        name: "todos_delete",
        method: "DELETE",
        sensitive: true,
        preview: {
          path: "/api/todos/{id}",
          title: "title",
          details: ["dueDate"],
        },
        hints: { destructive: true, idempotent: true },
      });
    });

    it.each([
      ["a path outside /api", { path: "/admin/{id}", title: "title" }],
      ["a dot segment", { path: "/api/todos/../{id}", title: "title" }],
      [
        "a placeholder that isn't a path parameter",
        { path: "/api/todos/{other}", title: "title" },
      ],
      ["an invalid field", { path: "/api/todos/{id}", title: "a.b" }],
      ["no title", { path: "/api/todos/{id}" }],
    ])("skips the operation for a preview with %s", (_label, preview) => {
      const problems: string[] = [];
      expect(buildApiOperations(source, doc(preview), problems)).toEqual([]);
      expect(problems.join()).toMatch(/invalid x-mcp preview/);
    });

    it("keeps a valid consequence and skips the operation for a bad one", () => {
      const consequence = {
        path: "/api/todos/{id}/usage",
        count: "entries",
        text: "{count} entries change",
      };
      const problems: string[] = [];
      const [tool] = buildApiTools(
        source,
        doc({ path: "/api/todos/{id}", title: "title", consequence }),
        problems,
      );
      expect(tool?.preview?.consequence).toEqual(consequence);
      for (const bad of [
        { ...consequence, text: "<b>{count}</b>" },
        { ...consequence, text: "no count" },
        { ...consequence, path: "/api/todos/{other}/usage" },
        { ...consequence, count: "a.b" },
      ]) {
        expect(
          buildApiOperations(
            source,
            doc({ path: "/api/todos/{id}", title: "title", consequence: bad }),
            problems,
          ),
        ).toEqual([]);
      }
    });

    describe("a batch tool's list preview", () => {
      const ids = {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: { type: "string", format: "uuid" },
      };
      const batch = (property: unknown, path = "/api/todos/{ids}") => ({
        paths: {
          "/batch-delete": {
            post: {
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["ids"],
                      properties: { ids: property, other: ids },
                    },
                  },
                },
              },
              "x-mcp": {
                name: "delete_many",
                description: "Deletes several todos.",
                scope: "todos:write",
                sensitive: true,
                preview: { path, title: "title", details: ["dueDate"] },
              },
            },
          },
        },
      });

      it("expands over a bounded array of uuids", () => {
        const problems: string[] = [];
        const [tool] = buildApiTools(source, batch(ids), problems);
        expect(problems).toEqual([]);
        expect(tool).toMatchObject({
          name: "todos_delete_many",
          method: "POST",
          sensitive: true,
          bodyParams: ["ids", "other"],
          preview: {
            path: "/api/todos/{ids}",
            title: "title",
            list: "ids",
          },
        });
      });

      it.each([
        ["no maxItems", { ...ids, maxItems: undefined }],
        ["items that aren't uuids", { ...ids, items: { type: "string" } }],
        ["a scalar", { type: "string", format: "uuid" }],
      ])("skips it for an array field with %s", (_label, property) => {
        const problems: string[] = [];
        expect(buildApiOperations(source, batch(property), problems)).toEqual(
          [],
        );
        expect(problems.join()).toMatch(/invalid x-mcp preview/);
      });

      it("skips it for two list placeholders", () => {
        const problems: string[] = [];
        expect(
          buildApiOperations(
            source,
            batch(ids, "/api/todos/{ids}/{other}"),
            problems,
          ),
        ).toEqual([]);
        expect(problems.join()).toMatch(/invalid x-mcp preview/);
      });
    });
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

  describe("arrays of objects in a body", () => {
    const recipeDoc = (line: Record<string, unknown>) => ({
      paths: {
        "/recipes": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SaveRecipeDto" },
                },
              },
            },
            "x-mcp": {
              name: "recipe_create",
              description: "d",
              scope: "todos:write",
            },
          },
        },
      },
      components: {
        schemas: {
          SaveRecipeDto: {
            type: "object",
            properties: {
              title: { type: "string" },
              steps: { type: "array", items: { type: "string" } },
              ingredients: {
                type: "array",
                maxItems: 100,
                items: { $ref: "#/components/schemas/RecipeLineDto" },
              },
            },
            required: ["title"],
          },
          RecipeLineDto: line,
        },
      },
    });

    it("accepts one level of flat objects, resolving the item $ref", () => {
      const problems: string[] = [];
      const [tool] = buildApiOperations(
        source,
        recipeDoc({
          type: "object",
          properties: {
            ingredientId: { type: "string", format: "uuid" },
            amount: { type: "string", nullable: true },
            unit: { type: "string", enum: ["G", "PIECE"], nullable: true },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["ingredientId"],
        }),
        problems,
      );
      expect(problems).toEqual([]);
      expect(tool!.inputSchema.properties["ingredients"]).toEqual({
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            ingredientId: { type: "string", format: "uuid" },
            amount: { type: ["string", "null"] },
            unit: { type: ["string", "null"], enum: ["G", "PIECE", null] },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["ingredientId"],
          additionalProperties: false,
        },
      });
      expect(tool!.bodyParams).toEqual(["title", "steps", "ingredients"]);
    });

    it.each([
      [
        "an object inside an item",
        {
          type: "object",
          properties: { ingredient: { type: "object", properties: {} } },
        },
      ],
      [
        "an array of objects inside an item",
        {
          type: "object",
          properties: {
            subs: {
              type: "array",
              items: { type: "object", properties: { a: { type: "string" } } },
            },
          },
        },
      ],
      [
        "a $ref inside an item",
        {
          type: "object",
          properties: { x: { $ref: "#/components/schemas/SaveRecipeDto" } },
        },
      ],
      ["an item without properties", { type: "object" }],
      [
        "an item that is itself a $ref",
        { $ref: "#/components/schemas/SaveRecipeDto" },
      ],
    ])("skips the operation for %s", (_label, line) => {
      const problems: string[] = [];
      expect(buildApiOperations(source, recipeDoc(line), problems)).toEqual([]);
      expect(problems.join()).toMatch(
        /body field ingredients has an unsupported schema/,
      );
    });

    it("refuses arrays of arrays", () => {
      const problems: string[] = [];
      const doc = recipeDoc({ type: "object", properties: {} });
      (
        doc.components.schemas.SaveRecipeDto.properties as Record<
          string,
          unknown
        >
      )["ingredients"] = {
        type: "array",
        items: { type: "array", items: { type: "string" } },
      };
      expect(buildApiOperations(source, doc, problems)).toEqual([]);
    });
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
        ["DELETE", "/api/todos/{id}", "todos:write"],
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
