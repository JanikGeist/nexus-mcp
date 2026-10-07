import {
  All,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Res,
} from "@nestjs/common";
import {
  PROBLEM_JSON,
  type ProblemDetails,
  statusTitle,
} from "@janikgeist/nexus-http";
import type { Response } from "express";
import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { SIGNING_KEYS } from "../auth/token-verifier";
import { ToolRegistry } from "../tools/tool-registry";
import { decide } from "./gate-rules";

/**
 * Traefik forwardAuth endpoint of the mcp-gate. Runs behind oauth2-proxy-bearer
 * on the *-bearer routers only, so it sees AI calls and nothing else. 200 lets
 * the request through; 401/403 stop it before the service.
 */
@Controller()
export class GateController {
  private readonly logger = new Logger("McpGate");

  constructor(
    @Inject(MCP_CONFIG) private readonly config: McpConfig,
    @Inject(SIGNING_KEYS) private readonly keys: JWTVerifyGetKey,
    private readonly registry: ToolRegistry,
  ) {}

  @All("verify")
  @HttpCode(200)
  async verify(
    @Headers() headers: Record<string, string | undefined>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProblemDetails | undefined> {
    const where = `${headers["x-forwarded-method"] ?? "?"} ${headers["x-forwarded-uri"]?.split("?")[0] ?? "?"}`;

    const token = /^Bearer\s+(\S+)$/i.exec(headers["authorization"] ?? "")?.[1];
    let claims: JWTPayload;
    try {
      if (!token) throw new Error("no bearer token");
      ({ payload: claims } = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer,
        audience: this.config.apiAudience,
        requiredClaims: ["sub", "exp", "azp"],
        clockTolerance: 30,
      }));
    } catch {
      this.logger.warn(`401 ${where}: invalid token`);
      return deny(res, 401);
    }

    const sources = this.config.specSources.filter(
      (s) => !this.registry.loaded(s.name),
    );
    if (sources.length > 0) {
      this.logger.warn(
        `403 ${where}: route map not loaded yet (${sources.map((s) => s.name).join(", ")})`,
      );
      return deny(res, 403);
    }

    const decision = decide(
      {
        method: headers["x-forwarded-method"],
        uri: headers["x-forwarded-uri"],
        host: headers["x-forwarded-host"],
      },
      claims,
      this.registry.operations(),
      { clientId: this.config.clientId, host: this.config.apiBaseUrl.host },
    );
    if (!decision.allow) {
      this.logger.warn(`403 ${where} (sub ${claims.sub}): ${decision.reason}`);
      return deny(res, 403);
    }
    return undefined;
  }
}

/**
 * Traefik passes a forwardAuth denial's body on to the caller, so it is a
 * Problem Details object like every other API error. The reason stays in the
 * log: telling the caller which rule failed would help probing.
 */
function deny(res: Response, status: 401 | 403): ProblemDetails {
  res.status(status).type(PROBLEM_JSON);
  return {
    type: "about:blank",
    title: statusTitle(status),
    status,
    detail:
      status === 401
        ? "The access token is missing or invalid"
        : "This call is not allowed for an AI client",
  };
}
