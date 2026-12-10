const DEFAULT_MAX_KEYS = 10_000;

/**
 * A fixed-window limiter in this process's memory, for local development, tests and runtimes without
 * shared state. It holds at most `maxKeys` buckets: each use moves a bucket to the newest end, and the
 * least recently used bucket is dropped when a new key would exceed the cap, so caller-chosen keys
 * cannot grow memory without bound.
 */
function createMemoryRateLimitStore({ now = () => Date.now(), maxKeys = DEFAULT_MAX_KEYS } = {}) {
  const buckets = new Map();
  const capacity = Math.max(1, Math.floor(Number(maxKeys) || DEFAULT_MAX_KEYS));

  function remember(key, bucket) {
    buckets.delete(key);
    buckets.set(key, bucket);
    while (buckets.size > capacity) buckets.delete(buckets.keys().next().value);
  }

  async function consume(key, { limit, windowMs }) {
    const resolvedLimit = Math.max(1, Number(limit) || 1);
    const resolvedWindow = Math.max(1000, Number(windowMs) || 60_000);
    const currentTime = now();
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= currentTime) {
      bucket = {
        count: 0,
        resetAt: currentTime + resolvedWindow,
      };
    }

    if (bucket.count >= resolvedLimit) {
      remember(key, bucket);
      return {
        allowed: false,
        remaining: 0,
        resetAt: bucket.resetAt,
      };
    }

    bucket.count += 1;
    remember(key, bucket);

    return {
      allowed: true,
      remaining: Math.max(0, resolvedLimit - bucket.count),
      resetAt: bucket.resetAt,
    };
  }

  return { consume, size: () => buckets.size };
}

/**
 * The rate-limit key for one recipient of one project environment. The recipient is normalised so
 * " +63 917-123-4567" and "+639171234567" share a limit, and the key is scoped to the caller's
 * project and environment so one tenant cannot use up another tenant's limit for a number.
 */
function recipientRateLimitKey(namespace, caller, recipient) {
  const raw = String(recipient ?? '').trim().toLowerCase();
  const normalised = /^[+\d\s().-]+$/.test(raw) ? raw.replace(/[\s().-]/g, '') : raw;
  return [namespace, caller.projectId, caller.environment, normalised].join(':');
}

module.exports = { createMemoryRateLimitStore, recipientRateLimitKey };
