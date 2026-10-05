import { ConflictException } from "@nestjs/common";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type { PrismaService } from "../../src/prisma/prisma.service";
import { loadMcpConfig } from "../../src/config/mcp-config";
import { AccessService } from "../../src/connections/access.service";
import { AcknowledgmentService } from "../../src/connections/acknowledgment.service";
import { RISK_NOTICE } from "../../src/connections/risk-notice";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const BEFORE = new Date("2026-10-05T08:00:00.000Z");
const AFTER = new Date("2026-10-05T09:00:00.000Z");

describe("AccessService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let access: AccessService;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    access = new AccessService(
      prisma as unknown as PrismaService,
      new AcknowledgmentService(prisma as unknown as PrismaService),
      loadMcpConfig(process.env),
    );
    prisma.riskAcknowledgment.count.mockResolvedValue(1);
    prisma.userState.findUnique.mockResolvedValue(null);
  });

  const connection = (status: string, activatedAt: Date | null = BEFORE) =>
    prisma.connection.findUnique.mockResolvedValue({
      status,
      activatedAt,
    } as never);

  it("lets an accepted, confirmed connection through", async () => {
    connection("ACTIVE");
    await expect(access.denial("sub-1", CLAUDE)).resolves.toBeUndefined();
    expect(prisma.riskAcknowledgment.count).toHaveBeenCalledWith({
      where: { userId: "sub-1", version: RISK_NOTICE.version },
    });
    expect(prisma.connection.findUnique).toHaveBeenCalledWith({
      where: { userId_clientId: { userId: "sub-1", clientId: CLAUDE } },
    });
  });

  it("asks for the risk notice first, before anything else", async () => {
    prisma.riskAcknowledgment.count.mockResolvedValue(0);
    connection("ACTIVE");
    await expect(access.denial("sub-1", CLAUDE)).resolves.toBe(
      "The user has to accept the AI connector terms at https://nexus.test/ai first. Ask them to do that, then try again.",
    );
    expect(prisma.connection.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["a pending connection", "PENDING"],
    ["a connection that couldn't be recorded", undefined],
  ])("asks to confirm %s", async (_label, status) => {
    if (status) connection(status, null);
    else prisma.connection.findUnique.mockResolvedValue(null);
    await expect(access.denial("sub-1", CLAUDE)).resolves.toMatch(
      /new AI connection: the user has to confirm it at https:\/\/nexus\.test\/ai/,
    );
  });

  it("refuses a disconnected connection, whatever token it presents", async () => {
    connection("BLOCKED");
    await expect(access.denial("sub-1", CLAUDE)).resolves.toMatch(
      /disconnected by the user. Only they can allow it again/,
    );
  });

  it("refuses an active connection last allowed before Disconnect all", async () => {
    connection("ACTIVE", BEFORE);
    prisma.userState.findUnique.mockResolvedValue({
      blockedSince: AFTER,
    } as never);
    await expect(access.denial("sub-1", CLAUDE)).resolves.toMatch(
      /disconnected by the user/,
    );
  });

  it("lets a connection allowed again after Disconnect all through", async () => {
    connection("ACTIVE", new Date("2026-10-05T10:00:00.000Z"));
    prisma.userState.findUnique.mockResolvedValue({
      blockedSince: AFTER,
    } as never);
    await expect(access.denial("sub-1", CLAUDE)).resolves.toBeUndefined();
  });
});

describe("AcknowledgmentService", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let service: AcknowledgmentService;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    service = new AcknowledgmentService(prisma as unknown as PrismaService);
  });

  it("shows the current notice and whether its version is accepted", async () => {
    prisma.riskAcknowledgment.findUnique.mockResolvedValue(null);
    await expect(service.get("sub-1")).resolves.toEqual({
      currentVersion: RISK_NOTICE.version,
      notice: RISK_NOTICE.paragraphs,
      accepted: false,
      acceptedAt: null,
    });
  });

  it("accepts the current version idempotently", async () => {
    prisma.riskAcknowledgment.upsert.mockResolvedValue({
      acceptedAt: AFTER,
    } as never);
    const view = await service.accept("sub-1", RISK_NOTICE.version);
    expect(view).toMatchObject({
      accepted: true,
      acceptedAt: AFTER.toISOString(),
    });
    expect(prisma.riskAcknowledgment.upsert).toHaveBeenCalledWith({
      where: {
        userId_version: { userId: "sub-1", version: RISK_NOTICE.version },
      },
      create: { userId: "sub-1", version: RISK_NOTICE.version },
      update: {},
    });
  });

  it("refuses an outdated version with 409", async () => {
    await expect(
      service.accept("sub-1", RISK_NOTICE.version + 1),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.riskAcknowledgment.upsert).not.toHaveBeenCalled();
  });
});
