// 固定窗口限流器
export interface RateDecision { allowed: boolean; retryAfterSeconds: number }
export interface RateLimiter { hit(key: string): RateDecision; readonly size: number }
interface Bucket { count: number; resetAt: number }

export function rateLimitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a positive integer`);
  return Number(raw);
}

export function createRateLimiter({ limit, windowMs = 60_000, maxKeys = 10_000, now = Date.now }: {
  limit: number; windowMs?: number; maxKeys?: number; now?: () => number;
}): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a positive integer');
  if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error('maxKeys must be a positive integer');
  const buckets = new Map<string, Bucket>();
  let nextSweep = now() + windowMs;
  const sweep = (at: number): void => {
    for (const [key, bucket] of buckets) if (bucket.resetAt <= at) buckets.delete(key);
    nextSweep = at + windowMs;
  };
  return {
    hit(key: string): RateDecision {
      const at = now();
      if (at >= nextSweep) sweep(at);
      let bucket = buckets.get(key);
      if (bucket && at >= bucket.resetAt) { buckets.delete(key); bucket = undefined; }
      if (!bucket) {
        if (buckets.size >= maxKeys) {
          sweep(at);
          if (buckets.size >= maxKeys) {
            const oldest = buckets.keys().next().value;
            if (oldest !== undefined) buckets.delete(oldest);
          }
        }
        bucket = { count: 0, resetAt: at + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      return { allowed: bucket.count <= limit, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - at) / 1000)) };
    },
    get size(): number { return buckets.size; },
  };
}