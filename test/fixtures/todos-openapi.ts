/** A JSON response that refers to a component schema. */
function json(status: string, schema: string) {
  return {
    [status]: {
      description: "",
      content: {
        "application/json": {
          schema: { $ref: `#/components/schemas/${schema}` },
        },
      },
    },
  };
}

/** Shape of nexus-todos' /openapi.json with @McpTool, trimmed to what the tool builder reads. */
export function todosSpec(): Record<string, unknown> {
  return {
    openapi: "3.0.0",
    servers: [{ url: "https://evil.example/ignored" }],
    paths: {
      "/": {
        get: {
          parameters: [
            {
              name: "day",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "status",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["OPEN", "DONE"] },
            },
            {
              name: "priority",
              in: "query",
              required: false,
              schema: { type: "number", minimum: 1, maximum: 4 },
            },
            { name: "x-trace", in: "header", schema: { type: "string" } },
          ],
          responses: json("200", "TodoPage"),
          "x-mcp": { name: "list", description: "Lists the user's todos." },
        },
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateTodoDto" },
              },
            },
          },
          responses: json("201", "TodoView"),
          "x-mcp": {
            name: "create",
            description: "Creates a todo.",
            scope: "todos:write",
          },
        },
      },
      "/{id}": {
        get: {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: json("200", "TodoView"),
          "x-mcp": { name: "get", description: "One todo." },
        },
        patch: {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/UpdateTodoDto" },
              },
            },
          },
          responses: json("200", "TodoView"),
          "x-mcp": {
            name: "update",
            description: "Changes a todo.",
            scope: "todos:write",
          },
        },
        delete: {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: { "204": { description: "" } },
          "x-mcp": {
            name: "delete",
            description: "Deletes a todo.",
            scope: "todos:write",
            sensitive: true,
            preview: {
              path: "/api/todos/{id}",
              title: "title",
              details: ["dueDate"],
            },
          },
        },
      },
      "/{id}/complete": {
        post: {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: json("201", "TodoView"),
          "x-mcp": {
            name: "complete",
            description: "Marks a todo as done.",
            scope: "todos:write",
            idempotentHint: true,
          },
        },
      },
      "/labels": {
        get: { "x-mcp": { name: "labels", description: "Labels." } },
      },
      "/recurring": { get: { parameters: [] } },
    },
    components: {
      schemas: {
        CreateTodoDto: {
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
        },
        TodoView: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            title: { type: "string" },
            description: { type: "string", nullable: true },
            dueDate: { type: "string", format: "date-time", nullable: true },
            priority: { type: "integer" },
            status: { type: "string", enum: ["OPEN", "DONE"] },
            labels: {
              type: "array",
              items: { $ref: "#/components/schemas/LabelView" },
            },
          },
          required: ["id", "title", "dueDate", "priority", "status", "labels"],
        },
        LabelView: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            color: { type: "string", nullable: true },
          },
          required: ["id", "name", "color"],
        },
        TodoPage: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: { $ref: "#/components/schemas/TodoView" },
            },
            nextCursor: { type: "string", nullable: true },
          },
          required: ["items", "nextCursor"],
        },
        UpdateTodoDto: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1, maxLength: 255 },
            dueDate: { type: "string", format: "date", nullable: true },
          },
        },
      },
    },
  };
}
