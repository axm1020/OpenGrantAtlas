export function createFixedWindowRateLimiter({
  windowMs = 60_000,
  limit = 60,
  maxBuckets = 10_000,
  now = () => performance.now()
} = {}) {
  for (const [name, value] of Object.entries({ windowMs, limit, maxBuckets })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
  }
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const buckets = new Map();

  function consume(key) {
    if (typeof key !== "string" || key.length === 0 || key.length > 512) {
      throw new TypeError("rate-limit key must be a non-empty string of at most 512 characters");
    }

    const currentTime = now();
    if (!Number.isFinite(currentTime)) throw new TypeError("rate-limit clock must return a finite number");

    const entry = buckets.get(key);
    if (entry && currentTime - entry.start < windowMs) {
      entry.count += 1;
      return entry.count > limit
        ? Math.max(1, Math.ceil((entry.start + windowMs - currentTime) / 1_000))
        : 0;
    }

    if (entry) buckets.delete(key);
    if (buckets.size >= maxBuckets) {
      let earliestExpiry = Number.POSITIVE_INFINITY;
      for (const [bucketKey, bucket] of buckets) {
        const expiresAt = bucket.start + windowMs;
        if (expiresAt <= currentTime) buckets.delete(bucketKey);
        else earliestExpiry = Math.min(earliestExpiry, expiresAt);
      }
      // Never evict an active client bucket: doing so would permit limit bypass.
      if (buckets.size >= maxBuckets) {
        return Math.max(1, Math.ceil((earliestExpiry - currentTime) / 1_000));
      }
    }

    buckets.set(key, { start: currentTime, count: 1 });
    return 0;
  }

  return Object.freeze({ consume });
}

import { performance } from "node:perf_hooks";
