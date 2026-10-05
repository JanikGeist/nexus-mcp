import { READ_SCOPE } from "../config/mcp-config";
import type { ApiOperation } from "../tools/openapi-tools";

/**
 * What the user sees for a scope: the same text as Keycloak's consent screen
 * (nexus-infra `make keycloak-mcp`), so a switch reads like what they allowed.
 */
const LABELS: Record<string, string> = {
  [READ_SCOPE]: "Read your Nexus data",
  "todos:write": "Create and change your todos",
  "meals:write": "Change your recipes, meal plan and shopping list",
};

export function scopeLabel(scope: string): string {
  return LABELS[scope] ?? scope;
}

/** The permissions an agent can hold: reading, plus every scope a loaded tool needs. */
export function knownScopes(operations: readonly ApiOperation[]): string[] {
  const writes = new Set(
    operations.map((op) => op.scope).filter((s) => s !== READ_SCOPE),
  );
  return [READ_SCOPE, ...[...writes].sort()];
}
