// Best-effort per-IP rate limiting for the API routes (token bucket).
//
// Each serverless instance keeps its own buckets, so this stops a single
// client from flooding an instance, not a distributed scraper. A Vercel WAF
// rate-limit rule on /api/* is the robust control.

const CAPACITY = 120; // burst size
const REFILL_PER_SECOND = 40; // sustained per second: one page polls up to 10 chains, ~20/s per route
const MAX_TRACKED = 10_000;

const buckets = new Map<string, { tokens: number; updatedAt: number }>();

/** The caller's IP. On Vercel these headers are set by the platform. */
export function clientIp(headers: Headers): string {
  return (
    headers.get("x-real-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

/** Takes one token. Returns seconds to wait when the bucket is empty, else 0. */
export function rateLimit(key: string): number {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= MAX_TRACKED) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    bucket = { tokens: CAPACITY, updatedAt: now };
    buckets.set(key, bucket);
  }
  bucket.tokens = Math.min(
    CAPACITY,
    bucket.tokens + ((now - bucket.updatedAt) / 1000) * REFILL_PER_SECOND
  );
  bucket.updatedAt = now;
  if (bucket.tokens < 1) {
    return Math.max(1, Math.ceil((1 - bucket.tokens) / REFILL_PER_SECOND));
  }
  bucket.tokens -= 1;
  return 0;
}
