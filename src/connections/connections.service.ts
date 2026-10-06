import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

/** Which AI clients a user has connected, and when they were last used. */
@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records an authenticated call by `clientId` for `userId`. Never fails the
   * request: bookkeeping errors are logged and swallowed.
   */
  async touch(
    userId: string,
    clientId: string,
    now = new Date(),
  ): Promise<void> {
    try {
      await this.prisma.connection.upsert({
        where: { userId_clientId: { userId, clientId } },
        create: { userId, clientId, firstSeen: now, lastSeen: now },
        update: { lastSeen: now },
      });
    } catch (err) {
      this.logger.warn(
        `could not record the connection of ${clientId} for ${userId}: ${(err as Error).message}`,
      );
    }
  }

  /** Forgets every connection of a deleted user. */
  async removeUser(userId: string): Promise<number> {
    const { count } = await this.prisma.connection.deleteMany({
      where: { userId },
    });
    return count;
  }
}
