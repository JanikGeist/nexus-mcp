import { Module } from "@nestjs/common";
import {
  MessagingModule,
  prismaIdempotencyStore,
} from "@janikgeist/nexus-messaging";
import { ConfigModule, MCP_CONFIG } from "./config/config.module";
import type { McpConfig } from "./config/mcp-config";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import {
  SIGNING_KEYS,
  TokenVerifier,
  remoteSigningKeys,
} from "./auth/token-verifier";
import { ConnectionsService } from "./connections/connections.service";
import { TokenExchanger } from "./auth/token-exchange";
import { ToolRegistry } from "./tools/tool-registry";
import { ApiToolRunner } from "./tools/api-tool-runner";
import { HealthController } from "./health/health.controller";
import { UserCleanupConsumer } from "./users/user-cleanup.consumer";

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    MessagingModule.forRoot({
      serviceName: "mcp",
      idempotency: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaIdempotencyStore(() => prisma.processedMessage),
      },
    }),
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: SIGNING_KEYS,
      inject: [MCP_CONFIG],
      useFactory: (config: McpConfig) => remoteSigningKeys(config),
    },
    TokenVerifier,
    TokenExchanger,
    ToolRegistry,
    ApiToolRunner,
    ConnectionsService,
    UserCleanupConsumer,
  ],
})
export class AppModule {}
