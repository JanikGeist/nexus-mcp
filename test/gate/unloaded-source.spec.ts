import { parseSpecSources } from "../../src/config/mcp-config";
import { unloadedSourceOf } from "../../src/gate/gate.controller";

describe("unloadedSourceOf", () => {
  const [todos, meals, plan] = parseSpecSources(
    "todos=http://t/openapi.json,meals=http://m/openapi.json,plan=http://p/openapi.json@/api/meals/plan",
    [],
  );

  it("finds the unloaded source a path falls under, base path included", () => {
    expect(unloadedSourceOf("/api/todos", [todos!])).toBe(todos);
    expect(unloadedSourceOf("/api/todos?day=x", [todos!])).toBe(todos);
    expect(unloadedSourceOf("/api/todos/abc/complete", [todos!])).toBe(todos);
    expect(unloadedSourceOf("/api/todos/", [todos!])).toBe(todos);
  });

  it("ignores case, so no spelling slips past", () => {
    expect(unloadedSourceOf("/API/Todos/x", [todos!])).toBe(todos);
  });

  it("leaves other sources and look-alike prefixes alone", () => {
    expect(unloadedSourceOf("/api/meals/x", [todos!])).toBeUndefined();
    expect(unloadedSourceOf("/api/todosx", [todos!])).toBeUndefined();
    expect(unloadedSourceOf("/api/todos", [])).toBeUndefined();
  });

  it("refuses a nested source's paths while the outer one is down", () => {
    expect(unloadedSourceOf("/api/meals/plan/week", [meals!])).toBe(meals);
    expect(unloadedSourceOf("/api/meals/plan/week", [plan!])).toBe(plan);
    expect(unloadedSourceOf("/api/meals/recipes", [plan!])).toBeUndefined();
  });

  it("treats a request without a URI as under every unloaded source", () => {
    expect(unloadedSourceOf(undefined, [meals!])).toBe(meals);
    expect(unloadedSourceOf("", [meals!])).toBe(meals);
  });
});
