import { generateKeyPairSync } from 'node:crypto';
import { createSharedServiceApp, type SharedServiceCaller } from '@apicenter/runtime';
import { RuntimeContextSigner } from '../../../../apps/gateway/src/domains/control-plane/runtime-context.signer';
import { createVerifyTokenRouteHandler } from '../../../../apps/gauth/src/features/verify-token/verify-token.route-handler';
import { AuthorizeService } from '../../../../apps/gauth/src/features/authorize/authorize.service';
import { TokenExchangeService } from '../../../../apps/gauth/src/features/token-exchange/token-exchange.service';
import type { GoogleOAuthCredential } from '../../../../apps/gauth/src/shared/credential-resolver';
import { createSignedOAuthState, OAUTH_STATE_TTL_MS, verifySignedOAuthState } from '../../../../apps/gauth/src/shared/oauth-state.signer';
import { GeocodingNoResultError, guarded } from '../../../../apps/geo/src/shared/geocoding-provider';
import { createGoogleGeocodingAdapter } from '../../../../apps/geo/src/shared/google-geocoding-adapter';
import { EmailRecipients, MAX_EMAIL_RECIPIENTS } from '../../../../apps/email/src/features/send-email/send-email.model';
import { MemoryEmailStore } from '../../../../apps/email/src/shared/email-store';
import { DailyLimitReachedError } from '../../../../apps/email/src/shared/email-policy-errors';

// The runtime caches its context keys on first read, so they are set before any request.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const kid = 'ctx-hardening-test';
process.env.APICENTER_RUNTIME_CONTEXT_PUBLIC_KEYS = JSON.stringify([{ ...publicKey.export({ format: 'jwk' }), kid }]);
const signer = new RuntimeContextSigner({
  APICENTER_RUNTIME_CONTEXT_SIGNING_KEY: JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid }),
});

async function post(app: any, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = await new Promise<any>((resolve) => { const instance = app.listen(0, () => resolve(instance)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('gauth /verify-token project resolution', () => {
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = originalEnv; });

  function verifyTokenApp() {
    const execute = jest.fn(async (_input: unknown, context: unknown) => ({ valid: true, context }));
    const { app } = createSharedServiceApp({ serviceId: 'gauth-test' });
    app.post('/verify-token', createVerifyTokenRouteHandler({ execute }));
    return { app, execute };
  }

  it('refuses production requests without a signed context, even when project headers are present', async () => {
    process.env.NODE_ENV = 'production';
    const { app, execute } = verifyTokenApp();
    const response = await post(app, '/verify-token', { idToken: 't' }, { 'X-APICenter-Project-Id': 'victim', 'X-APICenter-Environment': 'live' });
    expect(response).toMatchObject({ status: 403, body: { error: { code: 'CALLER_CONTEXT_REQUIRED' } } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('takes the project from the signed context, not from headers', async () => {
    process.env.NODE_ENV = 'production';
    const { app, execute } = verifyTokenApp();
    const context = signer.sign({
      identity: { organizationId: 'org_1', projectId: 'prj_signed', environmentId: 'env_1', environmentKind: 'live', applicationId: 'app_1', credentialId: 'crd_1' },
      capability: 'gauth', action: 'gauth:verify-token', requestId: 'req-1', now: new Date(),
    });
    const response = await post(app, '/verify-token', { idToken: 't' }, { 'X-APICenter-Context': context, 'X-APICenter-Project-Id': 'victim' });
    expect(response.status).toBe(200);
    expect(execute).toHaveBeenCalledWith({ idToken: 't' }, { projectId: 'prj_signed', environment: 'live' });
  });
});

describe('gauth OAuth hardening', () => {
  const env = { ...process.env };
  const credential: GoogleOAuthCredential = {
    source: 'project', projectId: 'p1', environment: 'test', displayName: 'P1',
    clientId: 'client', clientSecret: 'client-secret', redirectUri: 'https://p1.example/callback',
  };
  const state = () => createSignedOAuthState({ projectId: 'p1', environment: 'test', redirectUri: credential.redirectUri });
  beforeEach(() => { process.env = { ...env, NODE_ENV: 'test', GOOGLE_OAUTH_STATE_SECRET: 'state-secret-for-tests-0123456789' }; });
  afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

  it('expires the OAuth state after its TTL', () => {
    const issued = state();
    expect(verifySignedOAuthState(issued)).toMatchObject({ projectId: 'p1' });
    expect(verifySignedOAuthState(issued, process.env, Date.now() + OAUTH_STATE_TTL_MS + 1_000)).toBeNull();
  });

  it('accepts only S256 PKCE', () => {
    expect(() => new AuthorizeService().execute({ codeChallenge: 'abc', codeChallengeMethod: 'plain' }, credential))
      .toThrow(expect.objectContaining({ status: 400, code: 'UNSUPPORTED_PKCE_METHOD' }) as never);
    const url = new URL(new AuthorizeService().execute({ codeChallenge: 'abc' }, credential).authorizationUrl);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('answers a Google invalid_grant with 400 and only the error code', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: 'invalid_grant', error_description: 'Bad Request: internal detail' }), { status: 400 }));
    const error = await new TokenExchangeService().execute({ code: 'used-code', state: state() }, credential).catch((e) => e);
    expect(error).toMatchObject({ status: 400, code: 'GOOGLE_TOKEN_EXCHANGE_REJECTED', details: { providerError: 'invalid_grant' } });
    expect(JSON.stringify(error)).not.toContain('internal detail');
  });

  it('answers a Google 5xx with 502', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"error":"backend_error"}', { status: 500 }));
    await expect(new TokenExchangeService().execute({ code: 'code', state: state() }, credential))
      .rejects.toMatchObject({ status: 502, code: 'GOOGLE_TOKEN_EXCHANGE_FAILED' });
  });
});

describe('geo provider guard', () => {
  afterEach(() => jest.restoreAllMocks());
  const env = { GOOGLE_MAPS_API_KEY: 'key', GEO_PROVIDER_FAILURE_THRESHOLD: '1', GEO_PROVIDER_CIRCUIT_RESET_MS: '60000' } as NodeJS.ProcessEnv;
  const answer = (status: string) => new Response(JSON.stringify({ status, results: [] }), { status: 200 });

  it('does not open the circuit for addresses with no result, and passes the abort signal to fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('ZERO_RESULTS'));
    const provider = guarded(createGoogleGeocodingAdapter(env), env);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(provider.geocode({ address: 'nowhere' })).rejects.toBeInstanceOf(GeocodingNoResultError);
    }
    fetchSpy.mockImplementation(async () => answer('INVALID_REQUEST'));
    await expect(provider.geocode({ address: '' })).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect((fetchSpy.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('opens the circuit for a provider failure', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('REQUEST_DENIED'));
    const provider = guarded(createGoogleGeocodingAdapter(env), env);
    await expect(provider.geocode({ address: 'a' })).rejects.toThrow('REQUEST_DENIED');
    await expect(provider.geocode({ address: 'a' })).rejects.not.toBeInstanceOf(GeocodingNoResultError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('email recipient limits', () => {
  it('caps recipients and checks each address', () => {
    const many = Array.from({ length: MAX_EMAIL_RECIPIENTS + 1 }, (_, i) => `user${i}@example.test`);
    expect(() => new EmailRecipients(many)).toThrow(`at most ${MAX_EMAIL_RECIPIENTS}`);
    expect(new EmailRecipients(many.slice(0, MAX_EMAIL_RECIPIENTS)).getRecipients()).toHaveLength(MAX_EMAIL_RECIPIENTS);
    for (const bad of ['not-an-address', 'a b@example.test', 'a@b', 'x@y.z, other@y.z', `${'a'.repeat(320)}@example.test`]) {
      expect(() => new EmailRecipients(bad)).toThrow('Invalid email recipient');
    }
  });

  it('counts recipients, not messages, against the daily limit', async () => {
    const store = new MemoryEmailStore();
    const owner: SharedServiceCaller = { tribeId: 't', projectId: 'p', serviceId: 's', environment: 'test', model: 'application' };
    const reservation = (recipients: string[]) => ({
      requestedFrom: undefined, defaultFrom: 'no-reply@example.test', defaultDailyLimit: 3, provider: 'fake', recipients,
    });
    const send = async () => `provider-${Math.random()}`;
    await store.sendWithinDailyLimit(owner, reservation(['a@x.test', 'b@x.test']), send);
    await expect(store.sendWithinDailyLimit(owner, reservation(['c@x.test', 'd@x.test']), send)).rejects.toBeInstanceOf(DailyLimitReachedError);
    await expect(store.sendWithinDailyLimit(owner, reservation(['c@x.test']), send)).resolves.toMatchObject({ recipientCount: 1 });
  });
});
