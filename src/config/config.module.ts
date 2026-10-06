import { Global, Module } from "@nestjs/common";
import { loadMcpConfig } from "./mcp-config";

export const MCP_CONFIG = Symbol("MCP_CONFIG");

@Global()
@Module({
  providers: [{ provide: MCP_CONFIG, useFactory: () => loadMcpConfig() }],
  exports: [MCP_CONFIG],
})
export class ConfigModule {}
