import { readFileSync } from "node:fs";
import {
  MAX_OUTPUT_SCHEMA_CHARS,
  buildApiTools,
  buildOutputSchema,
} from "../../src/tools/openapi-tools";
import { outputProblem } from "../../src/tools/output-schema";

/** The OpenAPI documents of the services (their @McpTool routes), as `nest build` produces them. */
const load = (name: string): unknown =>
  JSON.parse(
    readFileSync(`${__dirname}/../fixtures/openapi/${name}.json`, "utf8"),
  );
const toolsOf = (name: string) =>
  buildApiTools(
    {
      name,
      specUrl: new URL(`http://${name}/openapi.json`),
      basePath: `/api/${name}`,
    },
    load(name),
    [],
  );

const document = (schemas: Record<string, unknown>) => ({
  components: { schemas },
});
const ok = (schema: Record<string, unknown>, status = "200") => ({
  [status]: { content: { "application/json": { schema } } },
});

describe("output schemas of the services' routes", () => {
  const todos = toolsOf("todos");
  const meals = toolsOf("meals");
  const vacations = toolsOf("vacations");
  const all = [...todos, ...meals, ...vacations];

  it("gives every tool whose route declares an object response an outputSchema", () => {
    expect(all).toHaveLength(51);
    const without = all
      .filter((t) => !t.outputSchema)
      .map((t) => t.name)
      .sort();
    // 204 routes have no body; two lists are top-level arrays (MCP wants an object).
    expect(without).toEqual([
      "meals_ingredients",
      "meals_plan_remove",
      "meals_recipe_delete",
      "meals_shopping_remove",
      "meals_units",
      "todos_delete",
      "todos_delete_many",
      "todos_label_delete",
      "todos_recurring_delete",
    ]);
  });

  it("keeps every schema an object schema that fits the size limit, without $refs", () => {
    for (const tool of all) {
      if (!tool.outputSchema) continue;
      const json = JSON.stringify(tool.outputSchema);
      expect([tool.name, tool.outputSchema.type]).toEqual([
        tool.name,
        "object",
      ]);
      expect([tool.name, json.length <= MAX_OUTPUT_SCHEMA_CHARS]).toEqual([
        tool.name,
        true,
      ]);
      expect([tool.name, json.includes("$ref")]).toEqual([tool.name, false]);
      expect([tool.name, json.includes('"nullable"')]).toEqual([
        tool.name,
        false,
      ]);
    }
  });

  const forTool = (name: string) => all.find((t) => t.name === name)!;
  const TODO = {
    id: "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f",
    ownerUserId: "sub-1",
    title: "Buy milk",
    description: null,
    dueDate: "2026-10-04T00:00:00.000Z",
    priority: 2,
    status: "OPEN",
    completedAt: null,
    recurringTodoId: null,
    createdAt: "2026-10-01T08:00:00.000Z",
    updatedAt: "2026-10-01T08:00:00.000Z",
    labels: [
      {
        id: "0b6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f",
        ownerUserId: "sub-1",
        name: "Home",
        color: null,
        createdAt: "2026-10-01T08:00:00.000Z",
        updatedAt: "2026-10-01T08:00:00.000Z",
      },
    ],
  };

  it("accepts what the services return (todos, nulls included)", async () => {
    const page = { items: [TODO], nextCursor: null };
    expect(await outputProblem(forTool("todos_list"), page)).toBeUndefined();
    expect(
      await outputProblem(forTool("todos_get"), { ...TODO, description: "x" }),
    ).toBeUndefined();
    expect(
      await outputProblem(forTool("todos_labels"), {
        items: TODO.labels,
        nextCursor: "0b6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f",
      }),
    ).toBeUndefined();
    // A field the service adds later does not invalidate results.
    expect(
      await outputProblem(forTool("todos_get"), { ...TODO, extra: 1 }),
    ).toBeUndefined();
  });

  it("accepts a trip with and without its nullable parts", async () => {
    const trip = {
      id: "3f6c1e2a-8b1d-4c3e-9f00-0a1b2c3d4e5f",
      name: "Italy",
      createdBy: "sub-1",
      maxProposalsPerUser: null,
      anonymousVoting: false,
      originCountry: null,
      status: "PLANNING",
      lockedProposalId: null,
      chatRoomId: null,
      createdAt: "2026-10-01T08:00:00.000Z",
      updatedAt: "2026-10-01T08:00:00.000Z",
      effectiveOriginCountry: null,
      originOverridden: false,
      myAccess: { owner: true, write: true },
      runoff: null,
      proposals: [],
    };
    const tool = forTool("vacations_trip");
    expect(await outputProblem(tool, trip)).toBeUndefined();
    expect(
      await outputProblem(tool, {
        ...trip,
        originCountry: { code: "DE", name: "Germany" },
        runoff: {
          finalistIds: ["a"],
          votesCast: 1,
          myVote: null,
          tallies: { a: 1 },
        },
      }),
    ).toBeUndefined();
    // A nullable reference is "this or null", not "this and null".
    expect(await outputProblem(tool, { ...trip, originCountry: "DE" })).toMatch(
      /./,
    );
  });

  it("refuses data that breaks the schema, without echoing the data", async () => {
    const tool = forTool("todos_list");
    const problem = await outputProblem(tool, {
      items: [{ ...TODO, title: "SECRET-TITLE", priority: "high" }],
      nextCursor: null,
    });
    expect(problem).toMatch(/must be integer/);
    expect(problem).not.toContain("SECRET");
    expect(
      await outputProblem(tool, { items: [], nextCursor: undefined }),
    ).toMatch(/nextCursor/);
    expect(await outputProblem(tool, [TODO])).toMatch(/./);
    expect(await outputProblem(tool, null)).toMatch(/./);
  });
});

describe("buildOutputSchema", () => {
  it("takes the 200 response, else the 201, inlines references and drops what is not whitelisted", () => {
    const doc = document({
      Page: {
        type: "object",
        properties: {
          items: { type: "array", items: { $ref: "#/components/schemas/Row" } },
          nextCursor: { type: "string", nullable: true },
        },
        required: ["items", "nextCursor", "ghost"],
        additionalProperties: false,
        "x-internal": true,
      },
      Row: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          at: { type: "string", format: "weird-format", example: "x" },
          kind: { type: "string", enum: ["A", "B"], nullable: true },
        },
      },
    });
    const schema = buildOutputSchema(
      ok({ $ref: "#/components/schemas/Page" }, "201"),
      doc,
    );
    expect(schema).toEqual({
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              at: { type: "string" },
              kind: { type: ["string", "null"], enum: ["A", "B", null] },
            },
          },
        },
        nextCursor: { type: ["string", "null"] },
      },
      required: ["items", "nextCursor"],
    });
  });

  it("turns a nullable reference (allOf) into this-or-null", () => {
    const doc = document({
      Inner: { type: "object", properties: { a: { type: "string" } } },
    });
    const schema = buildOutputSchema(
      ok({
        type: "object",
        properties: {
          inner: {
            nullable: true,
            type: "object",
            allOf: [{ $ref: "#/components/schemas/Inner" }],
          },
        },
      }),
      doc,
    );
    expect(schema!.properties).toEqual({
      inner: {
        anyOf: [
          {
            type: "object",
            allOf: [{ type: "object", properties: { a: { type: "string" } } }],
          },
          { type: "null" },
        ],
      },
    });
  });

  it.each([
    ["no response", undefined],
    ["no body (204)", { "204": { description: "" } }],
    [
      "a non-JSON body",
      { "200": { content: { "text/plain": { schema: {} } } } },
    ],
    ["a top-level array", ok({ type: "array", items: { type: "object" } })],
    ["a primitive", ok({ type: "string" })],
    ["a nullable root", ok({ type: "object", nullable: true })],
    ["a missing reference", ok({ $ref: "#/components/schemas/Nope" })],
    ["a foreign reference", ok({ $ref: "https://evil.example/schema" })],
    [
      "an unknown type",
      ok({ type: "object", properties: { a: { type: "blob" } } }),
    ],
  ])("gives no schema for %s", (_label, responses) => {
    expect(buildOutputSchema(responses as never, document({}))).toBeUndefined();
  });

  it("gives no schema for a recursive component, or one that is too deep, wide or large", () => {
    const node = {
      type: "object",
      properties: { child: { $ref: "#/components/schemas/Node" } },
    };
    expect(
      buildOutputSchema(
        ok({ $ref: "#/components/schemas/Node" }),
        document({ Node: node }),
      ),
    ).toBeUndefined();

    const many = Object.fromEntries(
      Array.from({ length: 700 }, (_, i) => [`f${i}`, { type: "string" }]),
    );
    expect(
      buildOutputSchema(ok({ type: "object", properties: many }), document({})),
    ).toBeUndefined();

    const long = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `field${i}`,
        { type: "string", enum: ["x".repeat(200)] },
      ]),
    );
    expect(
      buildOutputSchema(ok({ type: "object", properties: long }), document({})),
    ).toBeUndefined();
  });
});
