import { createHash } from 'node:crypto';
import { PayMongoError } from './payment-errors';
import { toNeutralError } from './provider-errors';
import type { Unchecked } from './unchecked';

const baseUrl = (process.env.PAYMONGO_BASE_URL || 'https://api.paymongo.com/v1').replace(/\/+$/, '');

export type PayMongoAccount = { id: string; kind: 'parent' | 'child' };

function secretKey(): string {
  const mode = process.env.PAYMENT_PROVIDER_MODE;
  return (mode === 'live' ? process.env.PAYMONGO_LIVE_SECRET_KEY : process.env.PAYMONGO_TEST_SECRET_KEY)
    || process.env.PAYMONGO_SECRET_KEY || '';
}

export function isMockMode(): boolean {
  if (process.env.PAYMENT_PROVIDER_MODE === 'mock') {
    if (process.env.NODE_ENV === 'production') throw new Error('Mock payments are forbidden in production');
    return true;
  }
  if (!secretKey()) {
    if (process.env.NODE_ENV === 'production') throw new Error('PayMongo secret key is required in production');
    return true;
  }
  return false;
}

/**
 * The deployed test environment: real provider test mode for payments, but simulated payouts and payee wallet checks,
 * because the provider's test mode has no payout wallet or consumer identity check.
 */
export function simulatesTestWallets(): boolean {
  return providerMode() === 'test';
}

export function providerMode(): string {
  if (isMockMode()) return 'mock';
  return process.env.PAYMENT_PROVIDER_MODE === 'test' ? 'test' : 'live';
}

export function hasPayMongoTestCredentials(): boolean {
  return process.env.PAYMENT_PROVIDER_MODE === 'test' && secretKey().startsWith('sk_test_');
}

/** One request of a multi-step provider flow, keyed so a retry of the whole flow repeats each step exactly once. */
export function stepIdempotencyKey(key: string | undefined, step: string): string | undefined {
  return key ? createHash('sha256').update(`${key}:${step}`).digest('hex') : undefined;
}

export function getAuthHeader(): string {
  const encoded = Buffer.from(`${secretKey()}:`).toString('base64');
  return `Basic ${encoded}`;
}

const INVALID_BODY = Symbol('invalid provider body');

/** The parsed JSON body; an empty body is `{}`, anything unparseable is INVALID_BODY. */
async function readBody(response: Response): Promise<unknown> {
  // Test doubles of fetch often provide only json().
  if (typeof response.text !== 'function') {
    try {
      return await response.json();
    } catch {
      return INVALID_BODY;
    }
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    return INVALID_BODY;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return INVALID_BODY;
  }
}

export async function paymongoRequest(endpoint: string, options: {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  /** The merchant account to act as. A child account is addressed with PayMongo's Account-ID header. */
  account?: PayMongoAccount;
} = {}): Promise<Unchecked> {
  if (isMockMode()) {
    return { data: { id: `mock_${Date.now()}`, attributes: { status: 'succeeded' } } };
  }

  const url = `${/^\/v\d+\//.test(endpoint) ? baseUrl.replace(/\/v\d+$/, '') : baseUrl}${endpoint}`;
  const headers: Record<string, string> = {
    Authorization: getAuthHeader(),
    'Content-Type': 'application/json',
  };
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  if (options.account?.kind === 'child') {
    headers['Account-ID'] = options.account.id;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(Number(process.env.PAYMONGO_REQUEST_TIMEOUT_MS || 15000)),
    });
  } catch (error) {
    // No response: the request may or may not have reached PayMongo. Callers that move money must treat
    // this as an unknown outcome, never as a rejection.
    const unreachable = new PayMongoError('The payment provider could not be reached.', 0, 'PROVIDER_UNREACHABLE');
    unreachable.provider = { status: 0, message: (error as Error).message };
    throw unreachable;
  }

  const body: Unchecked = await readBody(response);
  if (body === INVALID_BODY) {
    // A body that is not JSON (an HTML error page from a proxy, a cut-off response) says nothing about
    // what PayMongo did. Callers classify by providerStatus, so a 2xx or 5xx stays an unknown outcome.
    const invalid = new PayMongoError('The payment provider returned an unreadable response.', 502, 'PROVIDER_INVALID_RESPONSE');
    invalid.providerStatus = response.status;
    invalid.provider = { status: response.status, message: 'Response body is not JSON' };
    throw invalid;
  }
  if (!response.ok) {
    const errorDetails = Array.isArray(body?.errors) ? body.errors[0] : null;
    const providerCode: string | undefined = typeof errorDetails?.code === 'string' ? errorDetails.code : undefined;
    const neutral = toNeutralError(response.status, providerCode);
    const error = new PayMongoError(neutral.message, neutral.status, neutral.code, {
      ...(neutral.reason ? { reason: neutral.reason } : {}),
      ...(providerCode ? { deprecatedProviderCode: providerCode } : {}),
    });
    error.providerStatus = response.status;
    error.provider = { status: response.status, code: providerCode,
      message: errorDetails?.detail || body?.message, body };
    throw error;
  }

  return body;
}
