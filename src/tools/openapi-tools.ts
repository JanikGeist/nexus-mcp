import { READ_SCOPE, type SpecSource } from "../config/mcp-config";

/** The `x-mcp` extension `@McpTool` (nexus-authz) puts on an operation. */
interface McpExtension {
  name?: unknown;
  description?: unknown;
  scope?: unknown;
  sensitive?: unknown;
}

interface OpenApiParameter {
  name?: unknown;
  in?: unknown;
  required?: unknown;
  description?: unknown;
  schema?: Record<string, unknown>;
}

/** JSON Schema of a tool's input. */
export interface ToolInputSchema {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required: string[];
  additionalProperties: false;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const METHODS: ReadonlySet<string> = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
]);

/** A service operation opted in with `@McpTool` (any method). The mcp-gate allows exactly these. */
export interface ApiOperation {
  /** `<source>.<name>`, e.g. `todos.list`. */
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  method: HttpMethod;
  /** Public path template including the source's base path, e.g. `/api/todos/{id}`. */
  pathTemplate: string;
  pathParams: string[];
  queryParams: string[];
  /** Scope the exchanged token is requested with. */
  scope: string;
  sensitive: boolean;
  source: string;
}

/** An operation offered to AI clients as an MCP tool (GET only so far). */
export type ApiTool = ApiOperation & { method: "GET" };

const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
/** Characters a spec path may contain; `..`, `//`, schemes and query strings are rejected separately. */
const SAFE_PATH = /^\/[A-Za-z0-9_\-./{}~]*$/;
/** JSON Schema keywords copied from a parameter schema; anything else is dropped. */
const SCHEMA_KEYWORDS = [
  "type",
  "format",
  "pattern",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
] as const;
const PARAM_TYPES = new Set(["string", "number", "integer", "boolean"]);

/** The tools a service offers: its opted-in GET operations. */
export function buildApiTools(
  source: SpecSource,
  document: unknown,
  problems: string[],
): ApiTool[] {
  return toolsOf(buildApiOperations(source, document, problems), problems);
}

/** The subset of operations nexus-mcp lists as tools; the rest is reported. */
export function toolsOf(
  operations: ApiOperation[],
  problems: string[],
): ApiTool[] {
  const tools: ApiTool[] = [];
  for (const operation of operations) {
    if (operation.method === "GET") tools.push(operation as ApiTool);
    else
      problems.push(
        `${operation.source}: ${operation.method} ${operation.pathTemplate} skipped: only GET operations are tools so far`,
      );
  }
  return tools;
}

/**
 * Builds the operations a service opted in from its OpenAPI document. Only
 * operations marked with `x-mcp` qualify; everything doubtful is skipped and
 * reported in `problems` (a broken service spec must never widen what an AI
 * client can reach). GET defaults to `nexus:read`; other methods need their own
 * `<source>:*` scope. The spec's `servers` is ignored: the public base path
 * comes from nexus-mcp's own config.
 */
export function buildApiOperations(
  source: SpecSource,
  document: unknown,
  problems: string[],
): ApiOperation[] {
  const paths = (
    document as { paths?: Record<string, Record<string, unknown>> }
  )?.paths;
  if (!paths || typeof paths !== "object") {
    problems.push(`${source.name}: the document has no paths`);
    return [];
  }

  const tools: ApiOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, value] of Object.entries(item ?? {})) {
      const operation = value as {
        "x-mcp"?: McpExtension;
        parameters?: OpenApiParameter[];
      };
      const extension = operation?.["x-mcp"];
      if (!extension) continue;
      const where = `${source.name}: ${method.toUpperCase()} ${path}`;
      const skip = (reason: string) =>
        problems.push(`${where} skipped: ${reason}`);

      if (!METHODS.has(method)) {
        skip("unsupported method");
        continue;
      }
      if (!SAFE_PATH.test(path) || path.includes("..") || path.includes("//")) {
        skip("unsafe path");
        continue;
      }
      if (
        typeof extension.name !== "string" ||
        !TOOL_NAME.test(extension.name)
      ) {
        skip("invalid x-mcp name");
        continue;
      }
      if (
        typeof extension.description !== "string" ||
        !extension.description.trim()
      ) {
        skip("x-mcp description missing");
        continue;
      }
      const scope =
        extension.scope === undefined && method === "get"
          ? READ_SCOPE
          : extension.scope;
      if (
        typeof scope !== "string" ||
        (scope === READ_SCOPE && method !== "get") ||
        (scope !== READ_SCOPE && !scope.startsWith(`${source.name}:`))
      ) {
        skip(
          `scope ${String(scope)} is neither ${READ_SCOPE} nor ${source.name}:*`,
        );
        continue;
      }

      const input = buildInput(path, operation.parameters ?? []);
      if ("error" in input) {
        skip(input.error);
        continue;
      }
      const name = `${source.name}.${extension.name}`;
      if (tools.some((t) => t.name === name)) {
        skip(`duplicate tool name ${name}`);
        continue;
      }
      tools.push({
        name,
        description: extension.description.trim(),
        inputSchema: input.schema,
        method: method.toUpperCase() as HttpMethod,
        pathTemplate: `${source.basePath}${path === "/" ? "" : path}`,
        pathParams: input.pathParams,
        queryParams: input.queryParams,
        scope,
        sensitive: extension.sensitive === true,
        source: source.name,
      });
    }
  }
  return tools;
}

function buildInput(
  path: string,
  parameters: OpenApiParameter[],
):
  | { schema: ToolInputSchema; pathParams: string[]; queryParams: string[] }
  | { error: string } {
  const schema: ToolInputSchema = {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  };
  const pathParams: string[] = [];
  const queryParams: string[] = [];
  const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map(
    (m) => m[1] as string,
  );

  for (const param of parameters) {
    if (param.in !== "path" && param.in !== "query") continue; // headers and cookies are never model input
    if (
      typeof param.name !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_]*$/.test(param.name)
    ) {
      return { error: "parameter with an invalid name" };
    }
    const property = copySchema(param.schema);
    if (!property)
      return { error: `parameter ${param.name} has an unsupported schema` };
    if (typeof param.description === "string")
      property["description"] = param.description;

    if (param.in === "path") {
      if (!placeholders.includes(param.name))
        return { error: `path parameter ${param.name} is not in the path` };
      if (!(
        "format" in property ||
        "pattern" in property ||
        "enum" in property
      )) {
        return {
          error: `path parameter ${param.name} has no format, pattern or enum`,
        };
      }
      property["minLength"] = Math.max(1, Number(property["minLength"] ?? 1));
      pathParams.push(param.name);
      schema.required.push(param.name);
    } else {
      queryParams.push(param.name);
      if (param.required === true) schema.required.push(param.name);
    }
    schema.properties[param.name] = property;
  }

  const missing = placeholders.filter((p) => !pathParams.includes(p));
  if (missing.length > 0)
    return { error: `path parameter ${missing.join(", ")} is not described` };
  return { schema, pathParams, queryParams };
}

function copySchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (
    !schema ||
    typeof schema["type"] !== "string" ||
    !PARAM_TYPES.has(schema["type"])
  )
    return undefined;
  const copy: Record<string, unknown> = {};
  for (const keyword of SCHEMA_KEYWORDS) {
    if (schema[keyword] !== undefined) copy[keyword] = schema[keyword];
  }
  return copy;
}
