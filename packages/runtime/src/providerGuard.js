class ProviderGuardError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, provider?: string, operation?: string, statusCode?: number, details?: unknown }} [options]
   */
  constructor(message, { code, provider, operation, statusCode = 502, details } = {}) {
    super(message);
    this.name = 'ProviderGuardError';
    this.code = code;
    this.provider = provider;
    this.operation = operation;
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Rejects with PROVIDER_TIMEOUT when the work takes longer than `timeoutMs`. Pass the work as a function
 * `(signal) => promise` and hand `signal` to fetch (or any abortable call): the timeout then aborts the
 * request instead of leaving it running. A bare promise is still accepted, but cannot be cancelled.
 *
 * @template T
 * @param {Promise<T> | ((signal: AbortSignal) => Promise<T>)} work
 * @param {{ timeoutMs?: number, provider?: string, operation?: string }} [options]
 */
function withProviderTimeout(work, {
  timeoutMs,
  provider = 'unknown',
  operation = 'request',
} = {}) {
  const resolvedTimeout = Number(timeoutMs || 0);
  const bounded = Number.isFinite(resolvedTimeout) && resolvedTimeout > 0;
  const controller = new AbortController();
  let promise;
  try {
    promise = Promise.resolve(typeof work === 'function' ? work(controller.signal) : work);
  } catch (error) {
    return Promise.reject(error);
  }
  if (!bounded) return promise;

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderGuardError(
        `${provider} ${operation} timed out after ${resolvedTimeout}ms`,
        {
          code: 'PROVIDER_TIMEOUT',
          provider,
          operation,
          statusCode: 502,
          details: { timeoutMs: resolvedTimeout },
        },
      );
      controller.abort(error);
      reject(error);
    }, resolvedTimeout);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createCircuitBreaker({
  provider = 'unknown',
  failureThreshold = 5,
  resetAfterMs = 30_000,
  now = () => Date.now(),
} = {}) {
  let failures = 0;
  let openedAt;

  function isOpen() {
    if (openedAt === undefined) {
      return false;
    }

    if (now() - openedAt >= resetAfterMs) {
      failures = 0;
      openedAt = undefined;
      return false;
    }

    return true;
  }

  return {
    async exec(fn) {
      if (isOpen()) {
        throw new ProviderGuardError(
          `${provider} provider circuit is open`,
          {
            code: 'PROVIDER_CIRCUIT_OPEN',
            provider,
            operation: 'request',
            statusCode: 503,
          },
        );
      }

      try {
        const value = await fn();
        failures = 0;
        openedAt = undefined;
        return value;
      } catch (error) {
        failures += 1;
        if (failures >= failureThreshold) {
          openedAt = now();
        }
        throw error;
      }
    },
    state() {
      return {
        provider,
        failures,
        open: isOpen(),
        openedAt,
      };
    },
  };
}

module.exports = {
  ProviderGuardError,
  createCircuitBreaker,
  withProviderTimeout,
};
