import { READ_SCOPE, type SpecSource } from "../config/mcp-config";

/** The `x-mcp` extension `@McpTool` (nexus-authz) puts on an operation. */
interface McpExtension {
  name?: unknown;
  description?: unknown;
  scope?: unknown;
  sensitive?: unknown;
  /** Optional client hints; the method decides when absent. Never a control. */
  destructiveHint?: unknown;
  idempotentHint?: unknown;
}

interface OpenApiParameter {
  name?: unknown;
  in?: unknown;
  required?: unknown;
  description?: unknown;
  schema?: Record<string, unknown>;
}

interface OpenApiRequestBody {
  $ref?: unknown;
  required?: unknown;
  content?: Record<string, { schema?: Record<string, unknown> } | undefined>;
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
  /** Input properties sent as the JSON request body (top-level fields of the body schema). */
  bodyParams: string[];
  /** Scope the exchanged token is requested with, and the one the caller's token must carry. */
  scope: string;
  sensitive: boolean;
  /** Tool annotations for the client; hints only, never a control. */
  hints: { destructive: boolean; idempotent: boolean };
  source: string;
}

/** An operation offered to AI clients as an MCP tool. */
export type ApiTool = ApiOperation;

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
/** Extra keywords a body property of type array may carry. */
const ARRAY_KEYWORDS = ["minItems", "maxItems", "uniqueItems"] as const;
const COMPONENT_REF = /^#\/components\/schemas\/([A-Za-z0-9_.-]+)$/;
const PROPERTY_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Hints by method when `x-mcp` sets none: creating is additive, overwriting and deleting aren't. */
const DEFAULT_HINTS: Record<
  HttpMethod,
  { destructive: boolean; idempotent: boolean }
> = {
  GET: { destructive: false, idempotent: true },
  POST: { destructive: false, idempotent: false },
  PUT: { destructive: true, idempotent: true },
  PATCH: { destructive: true, idempotent: true },
  DELETE: { destructive: true, idempotent: true },
};

/** The tools a service offers. */
export function buildApiTools(
  source: SpecSource,
  document: unknown,
  problems: string[],
): ApiTool[] {
  return toolsOf(buildApiOperations(source, document, problems), problems);
}

/**
 * The subset of operations nexus-mcp lists as tools; the rest is reported.
 * Sensitive operations and DELETE wait for the approval flow (TKT-76).
 */
export function toolsOf(
  operations: ApiOperation[],
  problems: string[],
): ApiTool[] {
  const tools: ApiTool[] = [];
  for (const operation of operations) {
    const where = `${operation.source}: ${operation.method} ${operation.pathTemplate} skipped`;
    if (operation.sensitive)
      problems.push(`${where}: sensitive operations need approvals (TKT-76)`);
    else if (operation.method === "DELETE")
      problems.push(`${where}: DELETE operations need approvals (TKT-76)`);
    else tools.push(operation);
  }
  return tools;
}

/**
 * Builds the operations a service opted in from its OpenAPI document. Only
 * operations marked with `x-mcp` qualify; everything doubtful is skipped and
 * reported in `problems` (a broken service spec must never widen what an AI
 * client can reach). GET defaults to `nexus:read`; other methods must name
 * their own `<source>:*` scope (by convention `<source>:write`), and a GET may
 * only name a stricter one. The spec's `servers` is ignored: the public base
 * path comes from nexus-mcp's own config. A JSON request body's top-level
 * fields become tool input next to the path and query parameters.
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
        requestBody?: OpenApiRequestBody;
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
      const body = addBody(input.schema, operation.requestBody, document);
      if ("error" in body) {
        skip(body.error);
        continue;
      }
      if (method === "get" && body.bodyParams.length > 0) {
        skip("a GET operation with a request body");
        continue;
      }
      const name = `${source.name}.${extension.name}`;
      if (tools.some((t) => t.name === name)) {
        skip(`duplicate tool name ${name}`);
        continue;
      }
      const httpMethod = method.toUpperCase() as HttpMethod;
      const defaults = DEFAULT_HINTS[httpMethod];
      tools.push({
        name,
        description: extension.description.trim(),
        inputSchema: input.schema,
        method: httpMethod,
        pathTemplate: `${source.basePath}${path === "/" ? "" : path}`,
        pathParams: input.pathParams,
        queryParams: input.queryParams,
        bodyParams: body.bodyParams,
        scope,
        sensitive: extension.sensitive === true,
        hints: {
          destructive:
            typeof extension.destructiveHint === "boolean"
              ? extension.destructiveHint
              : defaults.destructive,
          idempotent:
            typeof extension.idempotentHint === "boolean"
              ? extension.idempotentHint
              : defaults.idempotent,
        },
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
    if (typeof param.name !== "string" || !PROPERTY_NAME.test(param.name)) {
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

/**
 * Adds the fields of a JSON request body to the tool input. The body must be
 * an object schema, inline or a `#/components/schemas/...` reference (resolved
 * once, no nesting); its fields may be scalars, arrays of scalars or nullable
 * scalars. Anything else skips the operation.
 */
function addBody(
  schema: ToolInputSchema,
  requestBody: OpenApiRequestBody | undefined,
  document: unknown,
): { bodyParams: string[] } | { error: string } {
  if (requestBody === undefined) return { bodyParams: [] };
  if (requestBody.$ref !== undefined)
    return { error: "request body references are not supported" };
  const content = requestBody.content ?? {};
  const json = content["application/json"];
  if (!json || Object.keys(content).length !== 1)
    return { error: "the request body is not plain application/json" };

  let body = json.schema;
  if (typeof body?.["$ref"] === "string") {
    const component = COMPONENT_REF.exec(body["$ref"])?.[1];
    const components = (
      document as {
        components?: { schemas?: Record<string, Record<string, unknown>> };
      }
    )?.components?.schemas;
    body = component ? components?.[component] : undefined;
    if (!body)
      return {
        error: `request body schema ${String(json.schema?.["$ref"])} not found`,
      };
  }
  const properties = body?.["properties"];
  if (
    body?.["type"] !== "object" ||
    !properties ||
    typeof properties !== "object"
  ) {
    return { error: "the request body is not an object schema" };
  }

  const bodyParams: string[] = [];
  const required = Array.isArray(body["required"]) ? body["required"] : [];
  for (const [name, value] of Object.entries(
    properties as Record<string, Record<string, unknown>>,
  )) {
    if (!PROPERTY_NAME.test(name))
      return { error: "body field with an invalid name" };
    if (name in schema.properties)
      return { error: `body field ${name} clashes with a parameter` };
    const property = copyBodySchema(value);
    if (!property)
      return { error: `body field ${name} has an unsupported schema` };
    schema.properties[name] = property;
    if (required.includes(name)) schema.required.push(name);
    bodyParams.push(name);
  }
  return { bodyParams };
}

function copyBodySchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (schema?.["type"] === "array") {
    const items = copySchema(schema["items"] as Record<string, unknown>);
    if (!items) return undefined;
    const copy: Record<string, unknown> = { type: "array", items };
    for (const keyword of ARRAY_KEYWORDS) {
      if (schema[keyword] !== undefined) copy[keyword] = schema[keyword];
    }
    if (typeof schema["description"] === "string")
      copy["description"] = schema["description"];
    return copy;
  }
  const copy = copySchema(schema);
  if (!copy) return undefined;
  if (typeof schema?.["description"] === "string")
    copy["description"] = schema["description"];
  // OpenAPI 3.0 `nullable` → JSON Schema; null is how a PATCH clears a field.
  if (schema?.["nullable"] === true) {
    copy["type"] = [copy["type"], "null"];
    if (Array.isArray(copy["enum"])) copy["enum"] = [...copy["enum"], null];
  }
  return copy;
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
