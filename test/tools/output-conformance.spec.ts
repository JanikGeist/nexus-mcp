import { existsSync, readdirSync, readFileSync } from "node:fs";
import { buildApiTools } from "../../src/tools/openapi-tools";
import { outputProblem } from "../../src/tools/output-schema";

/**
 * Golden samples: for every tool with an output schema, a real response of
 * the service (anonymised, as captured from the dev stack; see
 * test/fixtures/results/README.md) must validate against the schema nexus-mcp
 * derives from the service's OpenAPI document. Drift fails in both
 * directions: a tool without a sample, and a sample without a tool.
 */
const documents = `${__dirname}/../fixtures/openapi`;
const samples = `${__dirname}/../fixtures/results`;

const tools = ["todos", "meals", "vacations"].flatMap((name) =>
  buildApiTools(
    {
      name,
      specUrl: new URL(`http://${name}/openapi.json`),
      basePath: `/api/${name}`,
    },
    JSON.parse(readFileSync(`${documents}/${name}.json`, "utf8")),
    [],
  ),
);
const withSchema = tools.filter((t) => t.outputSchema);

/** Tools whose sample is not captured yet: one name per line, `#` starts a comment. */
const pendingFile = `${samples}/PENDING.txt`;
const pending = existsSync(pendingFile)
  ? readFileSync(pendingFile, "utf8")
      .split("\n")
      .map((line) => line.replace(/#.*/, "").trim())
      .filter(Boolean)
  : [];
const sampleNames = readdirSync(samples)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -".json".length));

describe("output schemas against golden samples of the services' responses", () => {
  it("has a sample for every tool with an output schema, except those listed as pending", () => {
    const missing = withSchema
      .map((t) => t.name)
      .filter((n) => !sampleNames.includes(n) && !pending.includes(n));
    expect(missing).toEqual([]);
  });

  it("has no sample for a tool without an output schema", () => {
    const names = withSchema.map((t) => t.name);
    expect(sampleNames.filter((n) => !names.includes(n))).toEqual([]);
  });

  it("lists only tools with an output schema as pending, and none that has a sample", () => {
    const names = withSchema.map((t) => t.name);
    expect(pending.filter((n) => !names.includes(n))).toEqual([]);
    expect(pending.filter((n) => sampleNames.includes(n))).toEqual([]);
  });

  it.each(withSchema.map((t) => [t.name, t] as const))(
    "validates the sample of %s",
    async (name, tool) => {
      if (!sampleNames.includes(name)) return; // pending (checked above)
      const sample: unknown = JSON.parse(
        readFileSync(`${samples}/${name}.json`, "utf8"),
      );
      expect(await outputProblem(tool, sample)).toBeUndefined();
    },
  );
});
