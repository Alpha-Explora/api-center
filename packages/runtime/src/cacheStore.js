const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * A TTL cache in this process's memory with a least-recently-used cap. A read moves an entry to the
 * newest end; a write that would exceed `maxEntries` first drops expired entries, then the least
 * recently used ones, so caller-chosen keys cannot grow memory without bound.
 */
function createMemoryCacheStore({ now = () => Date.now(), maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = new Map();
  const capacity = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES));

  function evict() {
    if (entries.size <= capacity) return;
    const currentTime = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= currentTime) entries.delete(key);
    }
    while (entries.size > capacity) entries.delete(entries.keys().next().value);
  }

  async function get(key) {
    const entry = entries.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return undefined;
    }

    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  }

  /**
   * @param {string} key
   * @param {unknown} value
   * @param {{ ttlMs?: number }} [options]
   */
  async function set(key, value, { ttlMs } = {}) {
    const resolvedTtl = Number(ttlMs || 0);
    if (!Number.isFinite(resolvedTtl) || resolvedTtl <= 0) {
      return;
    }

    entries.delete(key);
    entries.set(key, {
      value,
      expiresAt: now() + resolvedTtl,
    });
    evict();
  }

  async function deleteKey(key) {
    entries.delete(key);
  }

  return {
    get,
    set,
    delete: deleteKey,
    size: () => entries.size,
  };
}

module.exports = { createMemoryCacheStore };
