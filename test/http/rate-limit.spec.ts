import { RateLimiter } from "../../src/http/rate-limit";

describe("RateLimiter", () => {
  it("allows the limit per window and key, then answers with the seconds to wait", () => {
    const limiter = new RateLimiter(2, 60_000);
    expect(limiter.take("alice|claude", 0)).toEqual({ allowed: true });
    expect(limiter.take("alice|claude", 1_000)).toEqual({ allowed: true });
    expect(limiter.take("alice|claude", 15_000)).toEqual({
      allowed: false,
      retryAfter: 45,
    });
    // Another client of the same user, and another user, have their own budget.
    expect(limiter.take("alice|desktop", 15_000)).toEqual({ allowed: true });
    expect(limiter.take("bob|claude", 15_000)).toEqual({ allowed: true });
  });

  it("starts a new window once the old one is over", () => {
    const limiter = new RateLimiter(1, 60_000);
    expect(limiter.take("k", 0).allowed).toBe(true);
    expect(limiter.take("k", 59_999).allowed).toBe(false);
    expect(limiter.take("k", 60_000).allowed).toBe(true);
  });
});
