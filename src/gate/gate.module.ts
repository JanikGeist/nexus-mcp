import { Module } from "@nestjs/common";
import { MCP_CONFIG } from "../config/config.module";
import { SIGNING_KEYS, remoteSigningKeys } from "../auth/token-verifier";
import { ToolRegistry } from "../tools/tool-registry";
import { GateApprovals } from "./gate-approvals";
import { loadGateConfig, type GateConfig } from "./gate-config";
import { GateController } from "./gate.controller";
import { GateHealthController } from "./gate-health.controller";

/**
 * The mcp-gate: its own process and container, sharing only code with the MCP
 * endpoint (route map). Its own config (loadGateConfig: no client secret or
 * broker) and its own database user, which reads approvals and may only mark
 * one as passed. No outgoing calls except the services' OpenAPI documents and
 * the realm's signing keys.
 */
@Module({
  controllers: [GateController, GateHealthController],
  providers: [
    { provide: MCP_CONFIG, useFactory: () => loadGateConfig() },
    {
      provide: SIGNING_KEYS,
      inject: [MCP_CONFIG],
      useFactory: (config: GateConfig) => remoteSigningKeys(config),
    },
    ToolRegistry,
    GateApprovals,
  ],
})
export class GateModule {}
