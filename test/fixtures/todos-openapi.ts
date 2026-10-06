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
          "x-mcp": { name: "list", description: "Lists the user's todos." },
        },
        post: {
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
          "x-mcp": { name: "get", description: "One todo." },
        },
        delete: {
          parameters: [{ name: "id", in: "path", schema: { type: "string" } }],
        },
      },
      "/labels": {
        get: { "x-mcp": { name: "labels", description: "Labels." } },
      },
      "/recurring": { get: { parameters: [] } },
    },
  };
}
