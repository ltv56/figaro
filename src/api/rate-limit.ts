export class RateLimitExceededError extends Error {
  public readonly statusCode = 429;
  constructor(
    message: string,
    public readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = 'RateLimitExceededError';
  }
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  check(key: string, maxRequests: number, windowMs = 60_000): void {
    if (maxRequests <= 0) return;
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = this.hits.get(key) ?? [];
    const fresh = timestamps.filter((t) => t > cutoff);

    if (fresh.length >= maxRequests) {
      const oldest = fresh[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + windowMs - now) / 1000),
      );
      this.hits.set(key, fresh);
      throw new RateLimitExceededError(
        `Rate limit exceeded (${maxRequests} requests per ${Math.round(windowMs / 1000)}s)`,
        retryAfterSeconds,
      );
    }

    fresh.push(now);
    this.hits.set(key, fresh);

    // Opportunistic prune so map stays bounded
    if (this.hits.size > 1000) {
      for (const [k, list] of this.hits.entries()) {
        if (list.length === 0 || list[list.length - 1]! <= cutoff) {
          this.hits.delete(k);
        }
      }
    }
  }

  reset(): void {
    this.hits.clear();
  }
}
