/**
 * In-memory brute-force guard for sign-in (one backend instance, no extra
 * dependency). Counts failures in a sliding window and blocks once a limit is
 * hit; a successful sign-in clears that key. Cloudflare edge limits sit in
 * front of this in production (docs/plans/security-and-operations-plan.md).
 */

const WINDOW_MS = 15 * 60 * 1000;

export const LOGIN_LIMITS = {
  /** Wrong passwords for one email from one IP. */
  emailAndIp: 5,
  /** Any sign-in failures from one IP (spraying many emails). */
  ip: 30,
  /** Wrong 2FA codes for one user. */
  twoFactorUser: 5,
} as const;

type Bucket = { failures: number[] };
const buckets = new Map<string, Bucket>();

function recent(key: string, now: number): number[] {
  const bucket = buckets.get(key);
  if (!bucket) return [];
  bucket.failures = bucket.failures.filter((at) => now - at < WINDOW_MS);
  if (bucket.failures.length === 0) buckets.delete(key);
  return bucket.failures;
}

/** Seconds until `key` is allowed again, or 0 when it isn't blocked. */
export function retryAfterSeconds(key: string, limit: number, now = Date.now()): number {
  const failures = recent(key, now);
  if (failures.length < limit) return 0;
  const oldestCounted = failures[failures.length - limit]!;
  return Math.max(1, Math.ceil((oldestCounted + WINDOW_MS - now) / 1000));
}

export function recordFailure(key: string, now = Date.now()) {
  const bucket = buckets.get(key) ?? { failures: [] };
  bucket.failures.push(now);
  buckets.set(key, bucket);
}

export function clearFailures(key: string) {
  buckets.delete(key);
}

export const loginKeys = {
  emailAndIp: (email: string, ip: string) => `login:${email.toLowerCase()}|${ip}`,
  ip: (ip: string) => `login-ip:${ip}`,
  twoFactorUser: (userId: number) => `2fa:${userId}`,
};

/** Test helper. */
export function resetLoginThrottle() {
  buckets.clear();
}

// Drop idle keys now and then so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const key of buckets.keys()) recent(key, now);
}, WINDOW_MS).unref();
