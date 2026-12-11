const { createFailureResponse } = require('./app');
const { createScopedIdempotencyKey } = require('./idempotencyStore');
const { callerIdempotencyScope } = require('./sharedServiceCaller');

const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 255;

function headerValue(req, name) {
  const raw = typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()];
  return typeof raw === 'string' ? raw : undefined;
}

function idempotencyKeyFor(req, caller, { namespace, route }) {
  const clientKey = headerValue(req, 'Idempotency-Key')?.trim();
  if (!clientKey || clientKey.length < MIN_KEY_LENGTH || clientKey.length > MAX_KEY_LENGTH) {
    return { ok: false, response: createFailureResponse(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key must be between 16 and 255 characters') };
  }
  const key = createScopedIdempotencyKey({ namespace, route, clientKey, ...callerIdempotencyScope(caller) });
  if (!key) {
    return { ok: false, response: createFailureResponse(403, 'IDEMPOTENCY_CONTEXT_REQUIRED', 'Authenticated service, tribe, and environment context are required') };
  }
  return { ok: true, key };
}

function unavailable(code, message) {
  return { response: createFailureResponse(503, code, message) };
}

async function runIdempotentWrite({ store, key, body, ttlMs, outcome, limit, execute, classifyError }) {
  let claim;
  try {
    claim = await store.claim(key, body);
  } catch {
    return unavailable('IDEMPOTENCY_UNAVAILABLE', 'Idempotency storage is unavailable');
  }
  if (claim.status === 'replay') return { response: claim.response, replayed: true };
  if (claim.status !== 'claimed') {
    const [code, message] = claim.status === 'payload_mismatch'
      ? ['IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 'This idempotency key was already used with a different request']
      : claim.status === 'unknown'
        ? ['IDEMPOTENCY_OUTCOME_UNKNOWN', `The ${outcome} outcome is unknown; reconcile before using a new key`]
        : ['IDEMPOTENCY_KEY_IN_PROGRESS', 'This idempotency key is already being processed'];
    return { response: createFailureResponse(409, code, message) };
  }

  if (limit) {
    let refused;
    try {
      refused = await limit();
    } catch {
      try {
        await store.release(key, body);
      } catch {
        return unavailable('IDEMPOTENCY_UNAVAILABLE', 'Rate-limit storage failed and the idempotency claim could not be released');
      }
      return unavailable('RATE_LIMIT_UNAVAILABLE', 'Rate-limit storage is unavailable');
    }
    if (refused) {
      try {
        await store.release(key, body);
      } catch {
        return unavailable('IDEMPOTENCY_UNAVAILABLE', 'The request was rate-limited but its idempotency claim could not be released');
      }
      return { response: refused };
    }
  }

  let response;
  try {
    response = await execute();
  } catch (error) {
    const decision = classifyError(error);
    if (decision.performed === false) {
      try {
        await store.release(key, body);
      } catch {
        return unavailable('IDEMPOTENCY_UNAVAILABLE', 'The request failed but its idempotency claim could not be released');
      }
      return { response: decision.response };
    }
    try {
      await store.markUnknown(key, body);
    } catch {
      return unavailable('IDEMPOTENCY_OUTCOME_UNKNOWN', `The ${outcome} may have completed, but its outcome could not be recorded`);
    }
    return { response: decision.response };
  }

  try {
    await store.complete(key, body, response, { ttlMs });
  } catch {
    await store.markUnknown(key, body).catch(() => undefined);
    return unavailable('IDEMPOTENCY_OUTCOME_UNKNOWN', `The ${outcome} completed but its response could not be recorded; reconcile before retrying`);
  }
  return { response };
}

function sendIdempotentResult(res, { response, replayed }) {
  if (replayed) res.setHeader('x-idempotency-replayed', 'true');
  return res.status(response.status).json(response.body);
}

module.exports = { idempotencyKeyFor, runIdempotentWrite, sendIdempotentResult };
