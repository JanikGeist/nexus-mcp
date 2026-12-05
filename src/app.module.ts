import { Module } from "@nestjs/common";
import {
  MessagingModule,
  prismaIdempotencyStore,
  prismaOutboxStore,
} from "@nexusofconstructs/messaging";
import type { Prisma } from "@prisma/client";
import { AuthzModule } from "@nexusofconstructs/authz";
import { ConfigModule, MCP_CONFIG } from "./config/config.module";
import { ApprovalService } from "./approvals/approval.service";
import { ApprovalFlow } from "./approvals/approval-flow";
import { BulkWriteGuard } from "./approvals/bulk-write-guard";
import { RealtimePublisher } from "./approvals/realtime.publisher";
import type { McpConfig } from "./config/mcp-config";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import {
  SIGNING_KEYS,
  TokenVerifier,
  remoteSigningKeys,
} from "./auth/token-verifier";
import { ConnectionsService } from "./connections/connections.service";
import { AcknowledgmentService } from "./connections/acknowledgment.service";
import { AccessService } from "./connections/access.service";
import { ActivityService } from "./connections/activity.service";
import { PageController } from "./page/page.controller";
import { ApprovalActionsController } from "./page/approval-actions.controller";
import { PageRequestGuard } from "./page/page-request.guard";
import { TokenExchanger } from "./auth/token-exchange";
import { ToolRegistry } from "./tools/tool-registry";
import { ApiToolRunner } from "./tools/api-tool-runner";
import { HealthController } from "./health/health.controller";
import { UserCleanupConsumer } from "./users/user-cleanup.consumer";

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    // Delegation JWTs for nexus-realtime's internal publish (approvals banner).
    AuthzModule.forRoot({ serviceName: "nexus-mcp", callsServices: true }),
    MessagingModule.forRoot({
      serviceName: "mcp",
      // Notifications about new connections are written with the connection.
      outbox: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaOutboxStore<Prisma.TransactionClient>(prisma),
      },
      idempotency: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaIdempotencyStore<Prisma.TransactionClient>(prisma),
      },
    }),
  ],
  controllers: [HealthController, PageController, ApprovalActionsController],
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
    AcknowledgmentService,
    AccessService,
    ActivityService,
    ApprovalService,
    ApprovalFlow,
    BulkWriteGuard,
    RealtimePublisher,
    PageRequestGuard,
    UserCleanupConsumer,
  ],
})
export class AppModule {}
