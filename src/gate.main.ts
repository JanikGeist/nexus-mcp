import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { GateModule } from "./gate/gate.module";

// Entrypoint of the mcp-gate container (Traefik forwardAuth for AI Bearer
// calls). Same image as nexus-mcp, started with `node dist/src/gate.main`.
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(GateModule);
  app.disable("x-powered-by");
  await app.listen(process.env["PORT"] ?? 3000);
}

void bootstrap();
