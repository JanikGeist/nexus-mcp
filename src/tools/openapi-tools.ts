import { READ_SCOPE, type SpecSource } from "../config/mcp-config";

/** The `x-mcp` extension `@McpTool` (nexus-authz) puts on an operation. */
interface McpExtension {
  name?: unknown;
  description?: unknown;
  scope?: unknown;
  sensitive?: unknown;
  preview?: unknown;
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

/** A response as the OpenAPI document describes it. */
interface OpenApiResponse {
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
  /** `<source>_<name>`, e.g. `todos_list`: clients rewrite dots to underscores anyway, so descriptions can name tools as the model sees them. */
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  /**
   * JSON Schema of the result (the service's 200/201 JSON response, `$ref`s
   * inlined), when the route declares an object response that fits the limits
   * of `buildOutputSchema`; the tool then returns `structuredContent`. Absent
   * for routes with no body, a top-level array or primitive, or a schema that
   * is recursive or too large.
   */
  outputSchema?: OutputSchema;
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
  /** For sensitive operations: what the approval page reads to show the real item. */
  preview?: ToolPreview;
  /** Tool annotations for the client; hints only, never a control. */
  hints: { destructive: boolean; idempotent: boolean };
  source: string;
}

/**
 * The public read route of the item a sensitive call affects (placeholders are
 * path parameters of the operation) and the response fields to show. A batch
 * tool's preview may instead name one array argument of uuids (`list`): the
 * approval then shows one item per element.
 */
export interface ToolPreview {
  path: string;
  title: string;
  details: string[];
  /** The array argument whose elements fill its placeholder, one item each. */
  list?: string;
  /** A side effect shown before approving: a count read from `path`, put into `text`. */
  consequence?: { path: string; count: string; text: string };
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
/** Same rule as nexus-authz's @McpTool: a public /api path, no `..`, query or encoding. */
const PREVIEW_PATH =
  /^\/api\/[a-z][a-z0-9-]*(\/([A-Za-z0-9_-]+|\{[A-Za-z][A-Za-z0-9_]*\}))*$/;
const PREVIEW_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Same rule as nexus-authz: plain text with one `{count}`, at most 120 characters. */
const CONSEQUENCE_TEXT = /^[^{}<>]*\{count\}[^{}<>]*$/;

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
 * A sensitive operation needs a valid preview (it runs only after the user's
 * approval); DELETE is offered only as a sensitive operation.
 */
export function toolsOf(
  operations: ApiOperation[],
  problems: string[],
): ApiTool[] {
  const tools: ApiTool[] = [];
  for (const operation of operations) {
    const where = `${operation.source}: ${operation.method} ${operation.pathTemplate} skipped`;
    if (operation.sensitive && !operation.preview)
      problems.push(`${where}: a sensitive operation needs a valid preview`);
    else if (operation.method === "DELETE" && !operation.sensitive)
      problems.push(
        `${where}: DELETE is only offered as a sensitive operation`,
      );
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
        responses?: Record<string, OpenApiResponse | undefined>;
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
      const name = `${source.name}_${extension.name}`;
      if (tools.some((t) => t.name === name)) {
        skip(`duplicate tool name ${name}`);
        continue;
      }
      const preview = parsePreview(
        extension.preview,
        input.pathParams,
        input.schema,
      );
      if (extension.preview !== undefined && !preview) {
        skip("invalid x-mcp preview");
        continue;
      }
      const outputSchema = buildOutputSchema(operation.responses, document);
      const httpMethod = method.toUpperCase() as HttpMethod;
      const defaults = DEFAULT_HINTS[httpMethod];
      tools.push({
        name,
        description: extension.description.trim(),
        inputSchema: input.schema,
        ...(outputSchema ? { outputSchema } : {}),
        method: httpMethod,
        pathTemplate: `${source.basePath}${path === "/" ? "" : path}`,
        pathParams: input.pathParams,
        queryParams: input.queryParams,
        bodyParams: body.bodyParams,
        scope,
        sensitive: extension.sensitive === true,
        ...(preview ? { preview } : {}),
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

function parsePreview(
  value: unknown,
  pathParams: readonly string[],
  schema: ToolInputSchema,
): ToolPreview | undefined {
  if (!value || typeof value !== "object") return undefined;
  const {
    path,
    title,
    details = [],
    consequence,
  } = value as Record<string, unknown>;
  if (typeof path !== "string" || !PREVIEW_PATH.test(path)) return undefined;
  if (typeof title !== "string" || !PREVIEW_FIELD.test(title)) return undefined;
  if (
    !Array.isArray(details) ||
    details.some((d) => typeof d !== "string" || !PREVIEW_FIELD.test(d))
  )
    return undefined;
  const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map(
    (m) => m[1] as string,
  );
  const lists = placeholders.filter((p) => !pathParams.includes(p));
  if (lists.length > 1) return undefined;
  const list = lists[0];
  if (list !== undefined && !isIdList(schema.properties[list]))
    return undefined;
  const parsedConsequence = parseConsequence(consequence, pathParams);
  if (consequence !== undefined && !parsedConsequence) return undefined;
  return {
    path,
    title,
    details: details as string[],
    ...(list !== undefined ? { list } : {}),
    ...(parsedConsequence ? { consequence: parsedConsequence } : {}),
  };
}

/** A consequence is read once per call, so only path parameters fill it. */
function parseConsequence(
  value: unknown,
  pathParams: readonly string[],
): ToolPreview["consequence"] {
  if (!value || typeof value !== "object") return undefined;
  const { path, count, text } = value as Record<string, unknown>;
  if (typeof path !== "string" || !PREVIEW_PATH.test(path)) return undefined;
  if (typeof count !== "string" || !PREVIEW_FIELD.test(count)) return undefined;
  if (
    typeof text !== "string" ||
    text.length > 120 ||
    !CONSEQUENCE_TEXT.test(text)
  )
    return undefined;
  const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (placeholders.some((p) => !pathParams.includes(p as string)))
    return undefined;
  return { path, count, text };
}

/** An argument a list preview may expand: a bounded array of uuids. */
function isIdList(property: unknown): boolean {
  const schema = property as Record<string, unknown> | undefined;
  const items = schema?.["items"] as Record<string, unknown> | undefined;
  return (
    schema?.["type"] === "array" &&
    typeof schema["maxItems"] === "number" &&
    items?.["type"] === "string" &&
    items["format"] === "uuid"
  );
}

/**
 * Adds the fields of a JSON request body to the tool input. The body must be
 * an object schema, inline or a `#/components/schemas/...` reference (resolved
 * once); its fields may be scalars, nullable scalars, arrays of scalars, or
 * arrays of flat objects (e.g. recipe lines) whose own fields are scalars,
 * nullable scalars or arrays of scalars. Anything deeper skips the operation.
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

  const body = resolveRef(json.schema, document);
  if (!body)
    return {
      error: `request body schema ${String(json.schema?.["$ref"])} not found`,
    };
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
    const property = copyBodySchema(value, document);
    if (!property)
      return { error: `body field ${name} has an unsupported schema` };
    schema.properties[name] = property;
    if (required.includes(name)) schema.required.push(name);
    bodyParams.push(name);
  }
  return { bodyParams };
}

/** A `#/components/schemas/...` reference resolved once (a component that is itself a reference is not followed). */
function resolveRef(
  schema: Record<string, unknown> | undefined,
  document: unknown,
): Record<string, unknown> | undefined {
  if (typeof schema?.["$ref"] !== "string") return schema;
  const component = COMPONENT_REF.exec(schema["$ref"])?.[1];
  const components = (
    document as {
      components?: { schemas?: Record<string, Record<string, unknown>> };
    }
  )?.components?.schemas;
  const resolved = component ? components?.[component] : undefined;
  return resolved && resolved["$ref"] === undefined ? resolved : undefined;
}

/**
 * A body field's schema. `document` is passed for the top level only: there an
 * array may hold flat objects; inside such an object everything must be flat.
 */
function copyBodySchema(
  schema: Record<string, unknown> | undefined,
  document?: unknown,
): Record<string, unknown> | undefined {
  if (schema?.["type"] === "array") {
    const raw = schema["items"] as Record<string, unknown> | undefined;
    const itemSchema = document === undefined ? raw : resolveRef(raw, document);
    const items =
      document !== undefined && itemSchema?.["type"] === "object"
        ? copyObjectSchema(itemSchema)
        : copySchema(itemSchema);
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

/** A flat object (array item): its fields are scalars, nullable scalars or arrays of scalars. */
function copyObjectSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const properties = schema["properties"];
  if (!properties || typeof properties !== "object") return undefined;
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  const copy: Record<string, unknown> = {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  };
  for (const [name, value] of Object.entries(
    properties as Record<string, Record<string, unknown>>,
  )) {
    if (!PROPERTY_NAME.test(name)) return undefined;
    const property = copyBodySchema(value);
    if (!property) return undefined;
    (copy["properties"] as Record<string, unknown>)[name] = property;
    if (required.includes(name)) (copy["required"] as string[]).push(name);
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
  const hint = scalarHints(schema);
  if (hint.default !== undefined) copy["default"] = hint.default;
  if (hint.examples !== undefined) copy["examples"] = hint.examples;
  return copy;
}

/** A `default` or `example` is shown to the model: short plain scalars of the declared type only. */
const MAX_HINT_STRING = 100;
const MAX_EXAMPLES = 5;

function scalarHints(schema: Record<string, unknown>): {
  default?: string | number | boolean;
  examples?: Array<string | number | boolean>;
} {
  const type = schema["type"] as string;
  const fits = (value: unknown): value is string | number | boolean => {
    if (type === "string")
      return typeof value === "string" && value.length <= MAX_HINT_STRING;
    if (type === "integer") return Number.isInteger(value);
    if (type === "number")
      return typeof value === "number" && Number.isFinite(value);
    return typeof value === "boolean";
  };
  const out: ReturnType<typeof scalarHints> = {};
  if (fits(schema["default"])) out.default = schema["default"];
  // OpenAPI 3.0 has `example`; 3.1 / JSON Schema has `examples`.
  const listed = Array.isArray(schema["examples"])
    ? schema["examples"]
    : schema["example"] !== undefined
      ? [schema["example"]]
      : [];
  const examples = listed.filter(fits).slice(0, MAX_EXAMPLES);
  if (examples.length > 0) out.examples = examples;
  return out;
}

/** JSON Schema of a tool's result: always an object. */
export type OutputSchema = { type: "object" } & Record<string, unknown>;

/** Longest serialized output schema; a larger one costs every conversation more than it helps. */
export const MAX_OUTPUT_SCHEMA_CHARS = 24_000;
/** `$ref`s followed on one path, and schema nodes in total. */
const MAX_REF_DEPTH = 8;
const MAX_SCHEMA_NODES = 600;
const MAX_DESCRIPTION = 240;
/** Formats Ajv (with ajv-formats) knows; any other `format` is dropped, never rejected. */
const OUTPUT_FORMATS = new Set([
  "date-time",
  "date",
  "time",
  "uuid",
  "email",
  "uri",
]);
const OUTPUT_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
]);
/** Scalar keywords copied as they are (the input keywords plus array bounds). */
const OUTPUT_KEYWORDS = [
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
] as const;

/**
 * The tool's result schema from the operation's 200 (else 201) JSON response:
 * `$ref`s into `components.schemas` inlined, only the whitelisted keywords kept
 * (never `additionalProperties: false`: a field a service adds later must not
 * make results invalid), OpenAPI 3.0 `nullable` turned into JSON Schema.
 * `undefined` when there is no JSON body, the root is not an object (MCP
 * requires an object; a top-level array is not wrapped, since the tool would
 * then return something other than what the service sent), a reference is
 * missing or recursive, or the result exceeds the size limits.
 */
export function buildOutputSchema(
  responses: Record<string, OpenApiResponse | undefined> | undefined,
  document: unknown,
): OutputSchema | undefined {
  const response = responses?.["200"] ?? responses?.["201"];
  const content = response?.content;
  const schema = content?.["application/json"]?.schema;
  if (!schema) return undefined;
  const budget = { nodes: 0 };
  const converted = convertOutput(schema, document, [], budget);
  if (!converted || !isObjectSchema(converted)) return undefined;
  if (JSON.stringify(converted).length > MAX_OUTPUT_SCHEMA_CHARS)
    return undefined;
  return converted;
}

function isObjectSchema(
  schema: Record<string, unknown>,
): schema is OutputSchema {
  return schema["type"] === "object" && !schema["nullable"];
}

function convertOutput(
  schema: Record<string, unknown> | undefined,
  document: unknown,
  refs: readonly string[],
  budget: { nodes: number },
): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  if (++budget.nodes > MAX_SCHEMA_NODES) return undefined;

  if (typeof schema["$ref"] === "string") {
    const name = COMPONENT_REF.exec(schema["$ref"])?.[1];
    if (!name || refs.includes(name) || refs.length >= MAX_REF_DEPTH)
      return undefined;
    const components = (
      document as {
        components?: { schemas?: Record<string, Record<string, unknown>> };
      }
    )?.components?.schemas;
    return convertOutput(components?.[name], document, [...refs, name], budget);
  }

  const out: Record<string, unknown> = {};
  const type = schema["type"];
  if (type !== undefined) {
    if (typeof type !== "string" || !OUTPUT_TYPES.has(type)) return undefined;
    out["type"] = type;
  }
  if (
    typeof schema["format"] === "string" &&
    OUTPUT_FORMATS.has(schema["format"])
  )
    out["format"] = schema["format"];
  for (const keyword of OUTPUT_KEYWORDS) {
    if (schema[keyword] !== undefined) out[keyword] = schema[keyword];
  }
  if (typeof schema["description"] === "string")
    out["description"] = schema["description"].slice(0, MAX_DESCRIPTION);

  const properties = schema["properties"];
  if (properties !== undefined) {
    if (!properties || typeof properties !== "object") return undefined;
    const converted: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(properties)) {
      const property = convertOutput(
        value as Record<string, unknown>,
        document,
        refs,
        budget,
      );
      if (!property) return undefined;
      converted[name] = property;
    }
    out["properties"] = converted;
    if (Array.isArray(schema["required"])) {
      out["required"] = schema["required"].filter(
        (name): name is string => typeof name === "string" && name in converted,
      );
    }
  }
  const additional = schema["additionalProperties"];
  if (additional !== undefined) {
    if (additional === true) out["additionalProperties"] = true;
    else if (additional !== false) {
      const value = convertOutput(
        additional as Record<string, unknown>,
        document,
        refs,
        budget,
      );
      if (!value) return undefined;
      out["additionalProperties"] = value;
    }
    // `false` is dropped on purpose (see above).
  }
  if (schema["items"] !== undefined) {
    const items = convertOutput(
      schema["items"] as Record<string, unknown>,
      document,
      refs,
      budget,
    );
    if (!items) return undefined;
    out["items"] = items;
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const list = schema[keyword];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const converted = list.map((member) =>
      convertOutput(member as Record<string, unknown>, document, refs, budget),
    );
    if (converted.some((member) => member === undefined)) return undefined;
    out[keyword] = converted;
  }

  if (schema["nullable"] === true) return nullable(out);
  return out;
}

/**
 * OpenAPI 3.0 `nullable` as JSON Schema. A plain typed schema just gains
 * "null"; one that is built from `allOf`/`anyOf`/`oneOf` (the Swagger plugin
 * writes a nullable reference that way) becomes "this or null", because `null`
 * could never satisfy the members.
 */
function nullable(schema: Record<string, unknown>): Record<string, unknown> {
  const composed = ["allOf", "anyOf", "oneOf"].some((k) => k in schema);
  const type = schema["type"];
  if (composed || type === undefined) {
    const { description, ...rest } = schema;
    return {
      ...(description !== undefined ? { description } : {}),
      anyOf: [rest, { type: "null" }],
    };
  }
  const copy: Record<string, unknown> = { ...schema, type: [type, "null"] };
  if (Array.isArray(copy["enum"]) && !copy["enum"].includes(null))
    copy["enum"] = [...copy["enum"], null];
  return copy;
}
