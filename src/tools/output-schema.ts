import {
  fromJsonSchema,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { ApiTool } from "./openapi-tools";

/** What the client is told about a result's `structuredContent`: it is data, not instructions. */
export const TRUST_META = { "nexus/trust": "data" } as const;

const compiled = new WeakMap<
  object,
  StandardSchemaWithJSON<unknown, unknown> | null
>();

/**
 * The compiled validator of a tool's output schema, the same Ajv-backed one
 * the SDK uses for input; `undefined` when the tool has none or the schema
 * does not compile (the tool then returns text only, and says nothing about
 * a result shape it cannot check).
 */
export function outputValidator(
  tool: Pick<ApiTool, "outputSchema">,
): StandardSchemaWithJSON<unknown, unknown> | undefined {
  const schema = tool.outputSchema;
  if (!schema) return undefined;
  let validator = compiled.get(schema);
  if (validator === undefined) {
    try {
      validator = fromJsonSchema<unknown>(schema);
    } catch {
      validator = null;
    }
    compiled.set(schema, validator);
  }
  return validator ?? undefined;
}

/** `undefined` when `data` conforms, else why not (never contains the data). */
export async function outputProblem(
  tool: Pick<ApiTool, "outputSchema">,
  data: unknown,
): Promise<string | undefined> {
  const validator = outputValidator(tool);
  if (!validator) return "no usable output schema";
  const result = await validator["~standard"].validate(data);
  if (!result.issues) return undefined;
  return result.issues
    .slice(0, 3)
    .map((issue) => issue.message)
    .join("; ")
    .slice(0, 300);
}
