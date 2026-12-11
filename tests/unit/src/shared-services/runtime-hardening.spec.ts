import { EventEmitter } from 'node:events';
import {
  createAdminTokenGate,
  createDeliveryEventsHandler,
  createFailureResponse,
  createMemoryCacheStore,
  createMemoryIdempotencyStore,
  createMemoryRateLimitStore,
  createPostgresPool,
  createSharedRateLimitStore,
  createSharedServiceApp,
  createSuccessResponse,
  MessagingProviderError,
  postgresSsl,
  runIdempotentWrite,
  tokenMatches,
  withProviderTimeout,
  type EmailSender,
  type SmsSender,
} from '@apicenter/runtime';
import { createOtpApp } from '../../../../apps/otp/src/server';
import { MemoryOtpStore } from '../../../../apps/otp/src/shared/otp-store';

type Served = { status: number; body: any; headers: Headers };

async function call(app: { listen: (port: number, callback: () => void) => any }, path: string, init: RequestInit = {}): Promise<Served> {
  const server = await new Promise<any>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch {}
    return { status: response.status, body, headers: response.headers };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

describe('runIdempotentWrite', () => {
  const base = { key: 'key-1', body: { to: 'x' }, outcome: 'test delivery' };

  it('releases the claim when nothing was sent, so the same key runs the write again', async () => {
    const store = createMemoryIdempotencyStore();
    const failed = await runIdempotentWrite({
      ...base, store,
      execute: async () => { throw new MessagingProviderError('rejected', 'fake', 'refused'); },
      classifyError: () => ({ performed: false, response: createFailureResponse(502, 'PROVIDER_ERROR', 'refused') }),
    });
    expect(failed.response).toMatchObject({ status: 502, body: { error: { code: 'PROVIDER_ERROR' } } });

    const execute = jest.fn(async () => createSuccessResponse({ id: 'sent' }, 201));
    const retried = await runIdempotentWrite({ ...base, store, execute, classifyError: () => { throw new Error('unused'); } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(retried.response.status).toBe(201);
    const replay = await runIdempotentWrite({ ...base, store, execute, classifyError: () => { throw new Error('unused'); } });
    expect(replay).toMatchObject({ replayed: true, response: { status: 201 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('records an unknown outcome when the write may have happened', async () => {
    const store = createMemoryIdempotencyStore();
    await runIdempotentWrite({
      ...base, store,
      execute: async () => { throw new Error('socket hang up'); },
      classifyError: () => ({ performed: 'unknown', response: createFailureResponse(502, 'PROVIDER_ERROR', 'unknown') }),
    });
    const retried = await runIdempotentWrite({ ...base, store, execute: jest.fn(), classifyError: jest.fn() });
    expect(retried.response).toMatchObject({ status: 409, body: { error: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' } } });
  });

  it('releases the claim for a refused rate limit and for a failing limiter', async () => {
    const store = createMemoryIdempotencyStore();
    const refused = await runIdempotentWrite({
      ...base, store, limit: async () => createFailureResponse(429, 'RATE_LIMITED', 'slow down'),
      execute: jest.fn(), classifyError: jest.fn(),
    });
    expect(refused.response.status).toBe(429);
    const broken = await runIdempotentWrite({
      ...base, store, limit: async () => { throw new Error('db down'); }, execute: jest.fn(), classifyError: jest.fn(),
    });
    expect(broken.response).toMatchObject({ status: 503, body: { error: { code: 'RATE_LIMIT_UNAVAILABLE' } } });
    const ok = await runIdempotentWrite({ ...base, store, execute: async () => createSuccessResponse({}, 201), classifyError: jest.fn() });
    expect(ok.response.status).toBe(201);
  });
});

describe('OTP runtime idempotency after a provider failure', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.OTP_DELIVERY_MODE = 'provider';
    process.env.EMAIL_FROM_ADDRESS = 'no-reply@example.test';
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

  function app(error: Error) {
    const send = jest.fn(async () => { throw error; });
    const sms = { provider: 'fake', hasPlatformSender: () => true, configured: () => true, send } as unknown as SmsSender;
    const email = { provider: 'fake', configured: () => true, send } as unknown as EmailSender;
    return {
      send,
      app: createOtpApp({ store: new MemoryOtpStore(), senders: { sms, email },
        idempotencyStore: createMemoryIdempotencyStore(), rateLimitStore: createMemoryRateLimitStore() }),
    };
  }
  const generate = json({ channel: 'email', recipient: 'user@example.test' }, { 'Idempotency-Key': 'otp-retry-key-000001' });

  it('lets the same key try again after the provider refused the message', async () => {
    const { app: otp, send } = app(new MessagingProviderError('rejected', 'fake', 'invalid recipient'));
    const first = await call(otp, '/generate', generate);
    expect(first).toMatchObject({ status: 502, body: { error: { code: 'DELIVERY_FAILED' } } });
    const second = await call(otp, '/generate', generate);
    expect(second).toMatchObject({ status: 502, body: { error: { code: 'DELIVERY_FAILED' } } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps an unreachable provider\'s outcome unknown, so the same key cannot send twice', async () => {
    const { app: otp, send } = app(new MessagingProviderError('unreachable', 'fake', 'timeout'));
    expect((await call(otp, '/generate', generate)).status).toBe(502);
    const second = await call(otp, '/generate', generate);
    expect(second).toMatchObject({ status: 409, body: { error: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' } } });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('shared service app final handler', () => {
  function app() {
    const built = createSharedServiceApp({ serviceId: 'test-runtime' });
    built.app.get('/boom', async () => { throw new Error('password=hunter2 leaked'); });
    built.app.post('/echo', (req, res) => { res.json(req.body); });
    return built.app;
  }

  it('answers errors, bad JSON and unknown routes in the JSON envelope without internal messages', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const boom = await call(app(), '/boom');
    expect(boom).toMatchObject({ status: 500, body: { success: false, error: { code: 'INTERNAL_ERROR' } } });
    expect(JSON.stringify(boom.body)).not.toContain('hunter2');
    expect(errorLog).toHaveBeenCalled();

    const badJson = await call(app(), '/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"to":' });
    expect(badJson).toMatchObject({ status: 400, body: { success: false, error: { code: 'INVALID_JSON' } } });
    expect(badJson.headers.get('content-type')).toContain('application/json');

    const missing = await call(app(), '/nowhere');
    expect(missing).toMatchObject({ status: 404, body: { success: false, error: { code: 'NOT_FOUND' } } });
    errorLog.mockRestore();
  });
});

describe('admin and internal tokens', () => {
  it('compares tokens and refuses when none is configured', () => {
    expect(tokenMatches('secret', 'secret')).toBe(true);
    expect(tokenMatches('secret-but-longer', 'secret')).toBe(false);
    expect(tokenMatches(undefined, 'secret')).toBe(false);
    expect(tokenMatches('secret', undefined)).toBe(false);
  });

  it('gates admin routes with the shared 401 body', async () => {
    const { app } = createSharedServiceApp({ serviceId: 'admin-test' });
    app.get('/admin/thing', createAdminTokenGate({ header: 'X-Test-Admin-Token', expectedToken: 'admin', label: 'Test' }), (_req, res) => {
      res.json({ ok: true });
    });
    expect(await call(app, '/admin/thing', { headers: { 'X-Test-Admin-Token': 'nope' } }))
      .toMatchObject({ status: 401, body: { error: 'UNAUTHORIZED', message: 'Test admin token is invalid.' } });
    expect(await call(app, '/admin/thing', { headers: { 'X-Test-Admin-Token': 'admin' } })).toMatchObject({ status: 200 });
  });

  it('requires the internal token on delivery events, and refuses all of them in production without one', async () => {
    const apply = jest.fn(async () => ({ duplicate: false }));
    const event = { provider: 'fake', providerEventId: 'evt_1', messageId: 'msg_1', status: 'delivered', payload: {} };
    const build = (expectedToken: string | undefined, production: boolean) => {
      const { app } = createSharedServiceApp({ serviceId: 'events-test' });
      app.post('/delivery-events', createDeliveryEventsHandler({ expectedToken, statuses: ['delivered'], apply, label: 'Email', production }));
      return app;
    };

    expect(await call(build('internal', true), '/delivery-events', json(event)))
      .toMatchObject({ status: 401, body: { error: { code: 'DELIVERY_EVENTS_UNAUTHORIZED' } } });
    expect(await call(build('internal', true), '/delivery-events', json(event, { 'X-APICenter-Internal-Token': 'wrong' }))).toMatchObject({ status: 401 });
    expect(apply).not.toHaveBeenCalled();
    expect(await call(build('internal', true), '/delivery-events', json(event, { 'X-APICenter-Internal-Token': 'internal' })))
      .toMatchObject({ status: 200, body: { received: true, duplicate: false } });
    expect(apply).toHaveBeenCalledWith({ providerEventId: 'evt_1', provider: 'fake', providerMessageId: 'msg_1', status: 'delivered', payload: {} });

    expect(await call(build(undefined, true), '/delivery-events', json(event)))
      .toMatchObject({ status: 503, body: { error: { code: 'DELIVERY_EVENTS_NOT_CONFIGURED' } } });
    expect(await call(build(undefined, false), '/delivery-events', json(event))).toMatchObject({ status: 200 });
    expect(await call(build('internal', true), '/delivery-events', json({ ...event, status: 'exploded' }, { 'X-APICenter-Internal-Token': 'internal' })))
      .toMatchObject({ status: 400, body: { error: { code: 'INVALID_DELIVERY_EVENT' } } });
    expect(await call(build('internal', true), '/delivery-events', json({ ...event, provider: undefined }, { 'X-APICenter-Internal-Token': 'internal' })))
      .toMatchObject({ status: 400, body: { error: { code: 'INVALID_DELIVERY_EVENT' } } });
  });
});

describe('bounded in-memory state', () => {
  it('keeps at most maxKeys rate-limit buckets, dropping the least recently used', async () => {
    const limiter = createMemoryRateLimitStore({ maxKeys: 3 });
    for (let index = 0; index < 50; index += 1) await limiter.consume(`subject-${index}`, { limit: 1, windowMs: 60_000 });
    expect(limiter.size()).toBe(3);
    expect((await limiter.consume('subject-49', { limit: 1, windowMs: 60_000 })).allowed).toBe(false);
  });

  it('keeps at most maxEntries cache entries, dropping the least recently read', async () => {
    const cache = createMemoryCacheStore({ maxEntries: 2 });
    await cache.set('a', 1, { ttlMs: 60_000 });
    await cache.set('b', 2, { ttlMs: 60_000 });
    await cache.get('a');
    await cache.set('c', 3, { ttlMs: 60_000 });
    expect(cache.size()).toBe(2);
    expect(await cache.get('a')).toBe(1);
    expect(await cache.get('b')).toBeUndefined();
  });
});

describe('withProviderTimeout', () => {
  it('aborts the work it was given when the timeout fires', async () => {
    let seen: AbortSignal | undefined;
    const work = (signal: AbortSignal) => {
      seen = signal;
      return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    };
    await expect(withProviderTimeout(work, { timeoutMs: 10, provider: 'fake', operation: 'lookup' }))
      .rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    expect(seen?.aborted).toBe(true);
  });

  it('still accepts a bare promise', async () => {
    await expect(withProviderTimeout(Promise.resolve(7), { timeoutMs: 100, provider: 'fake', operation: 'x' })).resolves.toBe(7);
  });
});

describe('Postgres pools', () => {
  it('verifies the server certificate in production unless explicitly opted out', () => {
    expect(postgresSsl({ NODE_ENV: 'development' })).toBeUndefined();
    expect(postgresSsl({ NODE_ENV: 'production' })).toEqual({ rejectUnauthorized: true });
    expect(postgresSsl({ NODE_ENV: 'production', DATABASE_SSL_CA: 'line1\\nline2' })).toEqual({ rejectUnauthorized: true, ca: 'line1\nline2' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(postgresSsl({ NODE_ENV: 'production', DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })).toEqual({ rejectUnauthorized: false });
    warn.mockRestore();
  });

  it('logs an idle-client error instead of crashing the process', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const pool = createPostgresPool({ connectionString: 'postgres://user:secret@127.0.0.1:1/db', name: 'test-pool' });
    expect(pool.listenerCount('error')).toBe(1);
    expect(() => (pool as unknown as EventEmitter).emit('error', Object.assign(new Error('terminated'), { code: '57P01' }))).not.toThrow();
    const logged = String(errorLog.mock.calls[0][0]);
    expect(logged).toContain('apicenter_postgres_pool_error');
    expect(logged).not.toContain('secret');
    await pool.end();
    errorLog.mockRestore();
  });

  it('lets shared state use the runtime\'s own pool', async () => {
    const query = jest.fn(async () => ({ rows: [{ count: 1, reset_at: new Date(Date.now() + 60_000) }] }));
    const limiter = createSharedRateLimitStore({ schema: 'shared_otp', pool: { query } as never });
    expect((await limiter.consume('k', { limit: 2, windowMs: 60_000 })).allowed).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
