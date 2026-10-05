import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The Connected AI page API is for the user's own browser session only
 * (Traefik's cookie gate puts the identity headers on). On top of that:
 * - an `Authorization` header means a token-carrying client (an AI agent, an
 *   exchanged API token) and is refused outright, so an agent can never
 *   confirm or re-allow itself;
 * - a state change must come from the platform's own origin. `mcp.`, `ntfy.`
 *   and `ha.` are same-site with the main domain, so the session cookie's
 *   `SameSite=lax` alone wouldn't stop a request started from them.
 */
@Injectable()
export class PageRequestGuard implements CanActivate {
  private readonly origin: string;

  constructor(@Inject(MCP_CONFIG) config: McpConfig) {
    this.origin = config.apiBaseUrl.origin;
  }

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (req.headers.authorization !== undefined) {
      throw new UnauthorizedException("This API only accepts the web session");
    }
    if (!SAFE_METHODS.has(req.method) && req.headers.origin !== this.origin) {
      throw new ForbiddenException("Cross-origin request refused");
    }
    return true;
  }
}
