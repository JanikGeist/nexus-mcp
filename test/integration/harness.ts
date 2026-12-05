import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { OIDC_CONFIG } from "@nexusofconstructs/authz";
import { createTestOidc } from "@nexusofconstructs/authz/testing";
import { AmqpConnection } from "@nexusofconstructs/messaging";
import {
  createTestBroker,
  createTestDatabase,
  type TestBroker,
} from "@nexusofconstructs/testing";
import { AppModule } from "../../src/app.module";
import { configureApp } from "../../src/app.setup";
import { RealtimePublisher } from "../../src/approvals/realtime.publisher";
import { PrismaService } from "../../src/prisma/prisma.service";

export const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** The platform's own origin (MCP_API_BASE_URL in test/setup.ts). */
export const ORIGIN = "https://nexus.test";

export interface IntegrationApp {
  app: NestExpressApplication;
  prisma: PrismaService;
  broker: TestBroker;
  /** The migrated database's URL (its production-privileged user). */
  databaseUrl: string;
  /** Approval changes nexus-mcp would push to nexus-realtime. */
  published: Array<{ userId: string; event: string }>;
  /** Signed identity headers of a browser session, verified for real. */
  as(userId: string): Record<string, string>;
  close(): Promise<void>;
}

/**
 * The real app on its own migrated MySQL database and broker vhost. Stand-ins:
 * the OIDC issuer (a local test issuer the guards verify against) and the
 * push of approval changes to nexus-realtime (over HTTP).
 */
export async function startApp(): Promise<IntegrationApp> {
  const databaseUrl = await createTestDatabase();
  process.env["DATABASE_URL"] = databaseUrl;
  const broker = await createTestBroker();
  process.env["AMQP_URL"] = await broker.urlFor("mcp");

  const oidc = await createTestOidc();
  const headers = new Map<string, Record<string, string>>();
  for (const [userId, username] of [
    [ALICE, "alice"],
    [BOB, "bob"],
  ] as const) {
    headers.set(
      userId,
      await oidc.headers({
        userId,
        email: `${username}@example.com`,
        username,
        roles: ["ROLE_USER"],
      }),
    );
  }

  const published: IntegrationApp["published"] = [];
  const publisher: Pick<RealtimePublisher, "approvalChanged"> = {
    approvalChanged: (userId: string, event: string) => {
      published.push({ userId, event });
      return Promise.resolve();
    },
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(OIDC_CONFIG)
    .useValue(oidc.config)
    .overrideProvider(RealtimePublisher)
    .useValue(publisher)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  // Consumers declare their queues once the broker connection is up. Waiting
  // here keeps a short test file from closing the app mid-setup, which
  // amqp-connection-manager reports as an unhandled "Channel ended" error.
  const amqp = app.get(AmqpConnection);
  await Promise.all([
    amqp.consumeChannel.waitForConnect(),
    amqp.publishChannel.waitForConnect(),
  ]);

  return {
    app,
    prisma: app.get(PrismaService),
    broker,
    databaseUrl,
    published,
    as(userId) {
      const set = headers.get(userId);
      if (!set) throw new Error(`no identity for ${userId}`);
      return set;
    },
    async close() {
      await app.close();
      await broker.close();
    },
  };
}

/** Polls `check` until it stops throwing (consumers attach asynchronously). */
export async function eventually<T>(
  check: () => Promise<T>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
