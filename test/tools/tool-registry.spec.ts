import { parseSpecSources } from "../../src/config/mcp-config";
import {
  SPEC_RETRY_DELAYS_MS,
  ToolRegistry,
} from "../../src/tools/tool-registry";
import { todosSpec } from "../fixtures/todos-openapi";

describe("ToolRegistry", () => {
  const specSources = parseSpecSources(
    "todos=http://nexus-todos:3000/openapi.json,meals=http://nexus-meals:3000/openapi.json",
    [],
  );
  let registry: ToolRegistry;
  let down: Set<string>;
  let fetches: string[];

  beforeEach(() => {
    jest.useFakeTimers();
    down = new Set();
    fetches = [];
    registry = new ToolRegistry({ specSources, specRefreshMs: 300_000 });
    registry.fetchFn = async (input) => {
      const host = new URL(String(input)).hostname;
      fetches.push(host);
      return down.has(host)
        ? new Response("down", { status: 503 })
        : new Response(JSON.stringify(todosSpec()));
    };
  });

  afterEach(() => {
    registry.onModuleDestroy();
    jest.useRealTimers();
  });

  /** Lets a retry timer fire and its load finish. */
  const advance = async (ms: number) => {
    await jest.advanceTimersByTimeAsync(ms);
  };

  it("retries a source that failed with a growing delay until it loads, without waiting for the refresh", async () => {
    down.add("nexus-meals");
    await registry.onModuleInit();
    expect(registry.loaded("todos")).toBe(true);
    expect(registry.loaded("meals")).toBe(false);
    expect(fetches.filter((h) => h === "nexus-meals")).toHaveLength(1);

    // 2 s, 5 s, 15 s, then every 60 s.
    const meals = () => fetches.filter((h) => h === "nexus-meals").length;
    await advance(1_999);
    expect(meals()).toBe(1);
    await advance(1);
    expect(meals()).toBe(2);
    await advance(5_000);
    expect(meals()).toBe(3);
    await advance(15_000);
    expect(meals()).toBe(4);
    await advance(60_000);
    expect(meals()).toBe(5);
    await advance(60_000);
    expect(meals()).toBe(6);
    expect(fetches.filter((h) => h === "nexus-todos")).toHaveLength(1);

    down.delete("nexus-meals");
    await advance(60_000);
    expect(registry.loaded("meals")).toBe(true);
    expect(meals()).toBe(7);

    // Loaded: no more retries, only the periodic refresh (at 300 s).
    await advance(90_000);
    expect(meals()).toBe(7);
    await advance(10_000);
    expect(meals()).toBe(8);
  });

  it("starts the backoff over after a source loaded again, and keeps one retry per source", async () => {
    await registry.onModuleInit();
    down.add("nexus-todos");
    await registry.refresh();
    await registry.refresh();
    // Still loaded with its last good tools, and retried once, not twice.
    expect(registry.loaded("todos")).toBe(true);
    const todos = () => fetches.filter((h) => h === "nexus-todos").length;
    expect(todos()).toBe(3);
    await advance(SPEC_RETRY_DELAYS_MS[0]);
    expect(todos()).toBe(4);
    down.delete("nexus-todos");
    await advance(SPEC_RETRY_DELAYS_MS[1]);
    expect(todos()).toBe(5);

    down.add("nexus-todos");
    await registry.refresh();
    await advance(SPEC_RETRY_DELAYS_MS[0]);
    expect(todos()).toBe(7);
  });

  it("stops retrying when the module is destroyed", async () => {
    down.add("nexus-meals");
    await registry.onModuleInit();
    registry.onModuleDestroy();
    await advance(600_000);
    expect(fetches.filter((h) => h === "nexus-meals")).toHaveLength(1);
  });
});
