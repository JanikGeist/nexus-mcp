import type {
  ConsumerDefinition,
  MessageConsumers,
  ReceivedMessage,
} from "@nexusofconstructs/messaging";
import { PoisonMessageError } from "@nexusofconstructs/messaging";
import type { ConnectionsService } from "../../src/connections/connections.service";
import {
  UserCleanupConsumer,
  toUserDeleted,
  type UserDeleted,
} from "../../src/users/user-cleanup.consumer";

describe("UserCleanupConsumer", () => {
  let definition: ConsumerDefinition<UserDeleted>;
  const connections = { removeUser: jest.fn().mockResolvedValue(3) };

  beforeEach(async () => {
    const consumers = {
      register: jest.fn(async (d: ConsumerDefinition<UserDeleted>) => {
        definition = d;
      }),
    } as unknown as MessageConsumers;
    await new UserCleanupConsumer(
      consumers,
      connections as unknown as ConnectionsService,
    ).onModuleInit();
  });

  it("consumes user.user.deleted on mcp.user-cleanup", () => {
    expect(definition.purpose).toBe("user-cleanup");
    expect(definition.bindings).toEqual([
      { exchange: "nexus.events", routingKey: "user.user.deleted" },
    ]);
    expect(definition.validate).toBe(toUserDeleted);
  });

  it("removes the user's connections", async () => {
    const tx = { name: "tx" };
    await definition.handle({
      data: { userId: "sub-1" },
      tx,
    } as unknown as ReceivedMessage<UserDeleted>);
    expect(connections.removeUser).toHaveBeenCalledWith(tx, "sub-1");
  });

  it("parks an event without a userId", () => {
    expect(() => toUserDeleted({})).toThrow(PoisonMessageError);
    expect(() => toUserDeleted({ userId: 42 })).toThrow(PoisonMessageError);
  });
});
