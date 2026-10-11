import { Inject, Injectable } from "@nestjs/common";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { decodeJwt } from "jose";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { RateLimiter } from "../http/rate-limit";
import { identityOf } from "./token-verifier";

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";
/** Cached tokens are not reused in their last 30 s, so a call never starts with an expiring token. */
const EXPIRY_MARGIN_MS = 30_000;

/** The user (or their settings) hasn't granted the scope a tool needs. */
export class ScopeNotGrantedError extends Error {
  constructor(readonly scope: string) {
    super(`Permission '${scope}' is missing for this connection`);
  }
}

/** Keycloak refused the exchange, or nexus-mcp's own limits stopped it. */
export class TokenExchangeError extends Error {}

/**
 * The scope to request for a tool. Keycloak's standard token exchange lets the
 * requester *up*scope to any of its optional scopes, regardless of what the
 * user granted the AI client — so this function is the only barrier: the
 * result is the tool's scope if, and only if, the client's own token carries
 * it and the user hasn't switched it off. Never anything wider.
 */
export function exchangeScope(
  required: string,
  subjectScopes: readonly string[],
  disabledScopes: ReadonlySet<string> = new Set(),
): string {
  if (!subjectScopes.includes(required) || disabledScopes.has(required)) {
    throw new ScopeNotGrantedError(required);
  }
  return required;
}

/**
 * Exchanges the AI client's token (audience = the MCP URI) for a short-lived
 * token the services accept (audience `nexus-api`) — never passing the
 * client's token through. One token per (user, client, scope), cached until
 * shortly before it expires.
 */
@Injectable()
export class TokenExchanger {
  private readonly cache = new Map<
    string,
    { token: string; expiresAt: number }
  >();
  private readonly limiter: RateLimiter;
  /** Replaceable in tests. */
  fetchFn: typeof fetch = (input, init) => fetch(input, init);
  now: () => number = () => Date.now();

  constructor(@Inject(MCP_CONFIG) private readonly config: McpConfig) {
    this.limiter = new RateLimiter(config.exchangesPerMinute);
  }

  async tokenFor(
    auth: AuthInfo,
    requiredScope: string,
    disabledScopes?: ReadonlySet<string>,
  ): Promise<string> {
    const scope = exchangeScope(requiredScope, auth.scopes, disabledScopes);
    const { userId } = identityOf(auth);
    const key = `${userId}|${auth.clientId}|${scope}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > this.now())
      return cached.token;

    if (!this.limiter.take(userId, this.now()).allowed) {
      throw new TokenExchangeError(
        "too many token exchanges, try again in a minute",
      );
    }

    const response = await this.fetchFn(this.config.tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams([
        ["grant_type", TOKEN_EXCHANGE],
        ["client_id", this.config.clientId],
        ["client_secret", this.config.clientSecret],
        ["subject_token", auth.token],
        ["subject_token_type", ACCESS_TOKEN],
        ["requested_token_type", ACCESS_TOKEN],
        ...this.audiences().map((a) => ["audience", a]),
        ["scope", scope],
      ]),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !body.access_token) {
      throw new TokenExchangeError(
        `token exchange failed (${response.status} ${body.error ?? ""} ${body.error_description ?? ""})`.trim(),
      );
    }

    // Defense in depth: the new token must be for the same user and only for the API.
    const claims = decodeJwt(body.access_token);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const allowed = new Set(this.audiences());
    const granted =
      typeof claims["scope"] === "string" ? claims["scope"].split(" ") : [];
    if (
      claims.sub !== userId ||
      !audience.includes(this.config.apiAudience) ||
      audience.some((a) => !a || !allowed.has(a))
    ) {
      throw new TokenExchangeError(
        "token exchange returned a token for another user or audience",
      );
    }
    if (granted.some((s) => s.includes(":") && s !== scope)) {
      throw new TokenExchangeError(
        "token exchange returned a wider scope than requested",
      );
    }

    const expiresAt = this.now() + (body.expires_in ?? 60) * 1000;
    this.cache.set(key, { token: body.access_token, expiresAt });
    this.prune();
    return body.access_token;
  }

  /** Forgets cached tokens, e.g. when a connection is blocked or a scope switched off (TKT-80). */
  evict(userId: string, clientId?: string): void {
    const prefix =
      clientId === undefined ? `${userId}|` : `${userId}|${clientId}|`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  /** nexus-api, plus the services that exchange the token again for the user. */
  private audiences(): string[] {
    return [this.config.apiAudience, ...this.config.delegatingServices];
  }

  private prune(): void {
    if (this.cache.size < 1000) return;
    const now = this.now();
    for (const [key, entry] of this.cache)
      if (entry.expiresAt <= now) this.cache.delete(key);
  }
}
