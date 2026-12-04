import type { ApiOperation } from "../tools/openapi-tools";
import { isCalendarDate } from "../tools/path-formats";

/** What Traefik's forwardAuth tells the gate about the original request. */
export interface GateRequest {
  /** `X-Forwarded-Method`. */
  method: string | undefined;
  /** `X-Forwarded-Uri`: the raw request target (path + query, still percent-encoded). */
  uri: string | undefined;
  /** `X-Forwarded-Host`. */
  host: string | undefined;
}

/** Claims of an exchanged token the gate has already verified (signature, iss, exp, aud). */
export interface GateClaims {
  azp?: unknown;
  scope?: unknown;
  [claim: string]: unknown;
}

export type GateDecision =
  { allow: true; operation: ApiOperation } | { allow: false; reason: string };

/** Only unreserved characters and `/`: no percent-encoding, backslashes, `;` or the like in a tool path. */
const PLAIN_PATH = /^\/[A-Za-z0-9\-._~/]*$/;
const UUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * The edge check for AI calls (TKT-78), independent of nexus-mcp: an exchanged
 * token may only reach an operation a service opted in with `@McpTool`, with
 * the scope that operation needs, on the platform host, issued to nexus-mcp's
 * own client. Ambiguous paths are refused rather than normalised, so the gate
 * and the backends can never disagree about which route a request hits.
 */
export function decide(
  request: GateRequest,
  claims: GateClaims,
  operations: readonly ApiOperation[],
  expected: { clientId: string; host: string },
): GateDecision {
  const deny = (reason: string): GateDecision => ({ allow: false, reason });

  if (claims.azp !== expected.clientId)
    return deny("token was not issued to nexus-mcp");
  if (request.host?.toLowerCase() !== expected.host.toLowerCase())
    return deny("unexpected host");
  const method = request.method?.toUpperCase();
  if (!method || !request.uri) return deny("missing forwarded method or URI");

  const path = request.uri.split("?")[0] ?? "";
  if (!PLAIN_PATH.test(path))
    return deny("path contains encoded or unusual characters");
  const segments = path.slice(1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return deny("path contains empty, '.' or '..' segments");
  }
  if (segments.some((s) => /^(admin|internal)$/i.test(s)))
    return deny("admin and internal routes are never allowed");

  const operation = operations.find(
    (op) => op.method === method && matches(op, segments),
  );
  if (!operation) return deny(`${method} ${path} is not an opted-in operation`);

  const scopes =
    typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  if (!scopes.includes(operation.scope))
    return deny(`token lacks scope ${operation.scope}`);
  return { allow: true, operation };
}

/** Segment-by-segment match against the operation's template; parameters must satisfy their schema. */
function matches(operation: ApiOperation, segments: string[]): boolean {
  const template = operation.pathTemplate.slice(1).split("/");
  if (template.length !== segments.length) return false;
  return template.every((part, i) => {
    const value = segments[i] as string;
    const param = /^\{([^}]+)\}$/.exec(part)?.[1];
    if (!param) return part === value;
    const schema = operation.inputSchema.properties[param];
    return schema !== undefined && satisfies(schema, value);
  });
}

/** Path parameter checks; anything the gate doesn't understand is refused (fail closed). */
function satisfies(schema: Record<string, unknown>, value: string): boolean {
  if (Array.isArray(schema["enum"]))
    return schema["enum"].map(String).includes(value);
  if (schema["format"] !== undefined) {
    // Only the formats a path parameter is known to take; any other is refused.
    if (schema["format"] === "uuid") return UUID.test(value);
    if (schema["format"] === "date") return isCalendarDate(value);
    return false;
  }
  if (typeof schema["pattern"] === "string") {
    try {
      return new RegExp(`^(?:${schema["pattern"]})$`).test(value);
    } catch {
      return false;
    }
  }
  return false;
}
