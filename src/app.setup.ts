import { ValidationPipe } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import {
  applyRuntimeDefaults,
  ProblemDetailsFilter,
  problemValidationExceptionFactory,
} from "@nexusofconstructs/http";
import { mountMcp } from "./mcp/mcp.http";

/**
 * Everything main.ts sets up on the app besides listening, so the e2e tests
 * run against the same pipeline as production. Must run before `init()`:
 * the MCP routes go onto Express ahead of Nest's own routes and body parser.
 */
export function configureApp(app: NestExpressApplication): void {
  applyRuntimeDefaults(app);
  // Behind Traefik: the client IP and scheme come from X-Forwarded-*.
  app.set("trust proxy", 1);
  // The bearer token is the only credential; no framework banner needed.
  app.disable("x-powered-by");
  // The Connected AI page API (Nest controllers); /mcp validates with the SDK
  // and answers in JSON-RPC, so neither applies there.
  app.useGlobalFilters(new ProblemDetailsFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      exceptionFactory: problemValidationExceptionFactory,
    }),
  );
  mountMcp(app);
}
