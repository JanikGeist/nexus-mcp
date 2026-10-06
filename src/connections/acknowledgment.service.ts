import { ConflictException, Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RISK_NOTICE } from "./risk-notice";

export interface AcknowledgmentView {
  currentVersion: number;
  notice: readonly string[];
  /** The current version is accepted; an older acceptance doesn't count. */
  accepted: boolean;
  acceptedAt: string | null;
}

/** The risk notice and whether the user accepted its current version. */
@Injectable()
export class AcknowledgmentService {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<AcknowledgmentView> {
    const row = await this.prisma.riskAcknowledgment.findUnique({
      where: {
        userId_version: { userId, version: RISK_NOTICE.version },
      },
    });
    return view(row?.acceptedAt ?? null);
  }

  /**
   * Accepting is idempotent. The version the page showed must be the current
   * one, so nobody accepts a text they didn't see.
   */
  async accept(userId: string, version: number): Promise<AcknowledgmentView> {
    if (version !== RISK_NOTICE.version) {
      throw new ConflictException(
        "The notice has changed; read the current version and accept again",
      );
    }
    const row = await this.prisma.riskAcknowledgment.upsert({
      where: { userId_version: { userId, version } },
      create: { userId, version },
      update: {},
    });
    return view(row.acceptedAt);
  }

  async hasAccepted(userId: string): Promise<boolean> {
    const count = await this.prisma.riskAcknowledgment.count({
      where: { userId, version: RISK_NOTICE.version },
    });
    return count > 0;
  }
}

function view(acceptedAt: Date | null): AcknowledgmentView {
  return {
    currentVersion: RISK_NOTICE.version,
    notice: RISK_NOTICE.paragraphs,
    accepted: acceptedAt !== null,
    acceptedAt: acceptedAt?.toISOString() ?? null,
  };
}
