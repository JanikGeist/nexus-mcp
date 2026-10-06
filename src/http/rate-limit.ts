import type { RequestHandler } from "express";
import type { AuthenticatedRequest } from "./bearer-auth";
import { identityOf } from "../auth/token-verifier";

/**
 * Fixed one-minute windows per key, in memory. nexus-mcp runs as a single
 * container, so a shared store isn't needed; a restart resets the counters.
 */
export class RateLimiter {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  /** Counts one request for `key`; returns the seconds to wait when the window is full. */
  take(
    key: string,
    now = Date.now(),
  ): { allowed: true } | { allowed: false; retryAfter: number } {
    const window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      this.windows.set(key, { start: now, count: 1 });
      this.prune(now);
      return { allowed: true };
    }
    if (window.count < this.limit) {
      window.count++;
      return { allowed: true };
    }
    return {
      allowed: false,
      retryAfter: Math.ceil((window.start + this.windowMs - now) / 1000),
    };
  }

  /** Drops expired windows so idle (user, client) pairs don't accumulate. */
  private prune(now: number): void {
    if (this.windows.size < 1000) return;
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
  }
}

/** Limits authenticated MCP requests per (user, client); must run after `bearerAuth`. */
export function rateLimit(limiter: RateLimiter): RequestHandler {
  return (req, res, next) => {
    const auth = (req as AuthenticatedRequest).auth;
    const result = limiter.take(`${identityOf(auth).userId}|${auth.clientId}`);
    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfter));
      res
        .status(429)
        .json({ error: "rate_limited", retry_after: result.retryAfter });
      return;
    }
    next();
  };
}
