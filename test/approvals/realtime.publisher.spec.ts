import {
  DelegationTokenService,
  resolveAuthzOptions,
} from "@janikgeist/nexus-authz";
import { RealtimePublisher } from "../../src/approvals/realtime.publisher";
import { loadMcpConfig } from "../../src/config/mcp-config";

describe("RealtimePublisher", () => {
  it("publishes with a token addressed to nexus-realtime", async () => {
    const publisher = new RealtimePublisher(
      new DelegationTokenService(
        resolveAuthzOptions({
          serviceName: "nexus-mcp",
          secret: "test-secret-at-least-32-bytes-long!!",
          issuer: "http://auth.test",
        }),
      ),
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

    const [url, init] = fetchFn.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe("/internal/publish");
    const auth = (init.headers as Record<string, string>)["authorization"]!;
    const claims = JSON.parse(
      Buffer.from(auth.slice(7).split(".")[1]!, "base64url").toString(),
    ) as { aud: string };
    expect(claims.aud).toBe("nexus-realtime");
  });
});
