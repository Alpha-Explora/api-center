import { createCircuitBreaker, withProviderTimeout, recordProviderMetric, ProviderGuardError } from '@apicenter/runtime';

const providerTimeoutMs = 2_000;
const googleAuthCircuit = createCircuitBreaker({
  provider: 'google_oauth',
  failureThreshold: 5,
  resetAfterMs: 30_000,
});

/** Calls Google with a timeout that aborts the request, behind the circuit breaker, recording latency. */
export async function callGoogleProvider(operation: string, url: string, options: RequestInit): Promise<Response> {
  const startedAt = Date.now();
  try {
    const response = await googleAuthCircuit.exec(() => withProviderTimeout(
      (signal) => fetch(url, { ...options, signal }),
      {
        timeoutMs: providerTimeoutMs,
        provider: 'google_oauth',
        operation,
      },
    ));
    recordProviderMetric({
      serviceId: 'gauth',
      provider: 'google_oauth',
      operation,
      status: response.ok ? 'success' : 'error',
      latencyMs: Date.now() - startedAt,
    });
    return response;
  } catch (error) {
    recordProviderMetric({
      serviceId: 'gauth',
      provider: 'google_oauth',
      operation,
      status: 'error',
      latencyMs: Date.now() - startedAt,
    });
    throw error;
  }
}

/** A gauth failure the routes return as is: an APICenter status, code and message, and safe details. */
export interface GauthError {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export function isGauthError(error: unknown): error is GauthError {
  const candidate = error as Partial<GauthError> | null;
  return Boolean(candidate) && Number.isInteger(candidate?.status) && typeof candidate?.code === 'string'
    && typeof candidate?.message === 'string';
}

/** Google's short OAuth error code (`invalid_grant`, `invalid_client`), when it sent a well-formed one. */
function googleErrorCode(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | null | undefined)?.error;
  return typeof error === 'string' && /^[a-z_]{1,64}$/.test(error) ? error : undefined;
}

/** The fields gauth reads from Google's token endpoint answer. */
export interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

/**
 * Posts a form to Google's token endpoint and returns the JSON answer. Google's 4xx means the request will
 * never succeed (a used or expired code, a revoked refresh token, a wrong client), so it becomes a 400 that
 * callers must not retry, carrying only Google's short error code. A 5xx or an unreadable answer becomes a
 * 502. Google's full answer never reaches callers (ADR-0010); its error code goes to the log.
 */
export async function postGoogleTokenRequest(
  operation: 'token_exchange' | 'token_refresh',
  url: string,
  form: URLSearchParams,
  failure: { rejectedCode: string; rejectedMessage: string; failedCode: string; failedMessage: string },
): Promise<GoogleTokenResponse> {
  const response = await callGoogleProvider(operation, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok && body && typeof body === 'object') return body as GoogleTokenResponse;

  const providerError = googleErrorCode(body);
  console.warn(JSON.stringify({ type: 'apicenter_gauth_provider_error', operation, status: response.status, providerError }));
  if (response.status >= 400 && response.status < 500) {
    throw {
      status: 400,
      code: failure.rejectedCode,
      message: failure.rejectedMessage,
      ...(providerError ? { details: { providerError } } : {}),
    } satisfies GauthError;
  }
  throw { status: 502, code: failure.failedCode, message: failure.failedMessage } satisfies GauthError;
}

/**
 * The response for an error a gauth route caught: a GauthError as is, a timeout or open circuit as an
 * unavailable Google, and anything else as `fallback`. Raw provider answers and internal messages never pass.
 */
export function gauthErrorResponse(error: unknown, fallback: GauthError): GauthError {
  if (isGauthError(error)) {
    return { status: error.status, code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  }
  if (error instanceof ProviderGuardError) {
    return {
      status: error.statusCode,
      code: error.code === 'PROVIDER_CIRCUIT_OPEN' ? 'GOOGLE_UNAVAILABLE' : 'GOOGLE_TIMEOUT',
      message: error.code === 'PROVIDER_CIRCUIT_OPEN' ? 'Google sign-in is temporarily unavailable.' : 'Google did not answer in time.',
    };
  }
  return fallback;
}
