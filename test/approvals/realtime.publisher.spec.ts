import type { ServiceTokenClient } from "@nexusofconstructs/authz";
import { RealtimePublisher } from "../../src/approvals/realtime.publisher";
import { loadMcpConfig } from "../../src/config/mcp-config";

describe("RealtimePublisher", () => {
  it("publishes with nexus-mcp's own token for nexus-realtime", async () => {
    const authHeader = jest
      .fn()
      .mockResolvedValue({ authorization: "Bearer service-token" });
    const publisher = new RealtimePublisher(
      { authHeader } as unknown as ServiceTokenClient,
      loadMcpConfig(),
    );
    const fetchFn = jest
      .fn()
      .mockResolvedValue(new Response(null, { status: 202 }));
    publisher.fetchFn = fetchFn;

    await publisher.approvalChanged("user-1", "approval.created", {
      approvalId: "a-1",
      status: "PENDING",
    });

    expect(authHeader).toHaveBeenCalledWith("nexus-realtime");
    const [url, init] = fetchFn.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe("/internal/publish");
    expect((init.headers as Record<string, string>)["authorization"]).toBe(
      "Bearer service-token",
    );
  });

  it("stays best effort when no token can be had", async () => {
    const publisher = new RealtimePublisher(
      {
        authHeader: jest.fn().mockRejectedValue(new Error("keycloak down")),
      } as unknown as ServiceTokenClient,
      loadMcpConfig(),
    );
    const fetchFn = jest.fn();
    publisher.fetchFn = fetchFn;

    await expect(
      publisher.approvalChanged("user-1", "approval.created", {
        approvalId: "a-1",
        status: "PENDING",
      }),
    ).resolves.toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
