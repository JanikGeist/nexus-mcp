import { Module } from "@nestjs/common";
import { ConfigModule, MCP_CONFIG } from "../config/config.module";
import type { McpConfig } from "../config/mcp-config";
import { SIGNING_KEYS, remoteSigningKeys } from "../auth/token-verifier";
import { HealthController } from "../health/health.controller";
import { ToolRegistry } from "../tools/tool-registry";
import { GateController } from "./gate.controller";

/**
 * The mcp-gate: its own process and container, sharing only code with the MCP
 * endpoint (route map, config). No database, no broker, no outgoing calls
 * except the services' OpenAPI documents and the realm's signing keys.
 */
@Module({
  imports: [ConfigModule],
  controllers: [GateController, HealthController],
  providers: [
    {
      provide: SIGNING_KEYS,
      inject: [MCP_CONFIG],
      useFactory: (config: McpConfig) => remoteSigningKeys(config),
    },
    ToolRegistry,
  ],
})
export class GateModule {}
