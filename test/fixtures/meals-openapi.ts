/** The plan-day routes of nexus-meals' /openapi.json, trimmed to what the tool builder reads. */
export function mealsPlanSpec(): Record<string, unknown> {
  const date = {
    name: "date",
    in: "path",
    required: true,
    schema: { type: "string", format: "date" },
  };
  return {
    openapi: "3.0.0",
    paths: {
      "/plan/days/{date}": {
        get: {
          parameters: [date],
          "x-mcp": { name: "plan_day", description: "One plan day." },
        },
      },
      "/plan/days/{date}/entries": {
        delete: {
          parameters: [date],
          "x-mcp": {
            name: "plan_clear",
            description: "Clears a plan day.",
            scope: "meals:write",
            sensitive: true,
            preview: { path: "/api/meals/plan/days/{date}", title: "date" },
          },
        },
      },
    },
  };
}
