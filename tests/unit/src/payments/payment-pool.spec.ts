import type { Pool } from 'pg';
import { createPaymentEventPool } from '../../../../apps/payments/src/events/paymentEventDispatcher';
import { PaymentOwnerStore } from '../../../../apps/payments/src/shared/payment-owner-store';

const URL = 'postgres://payments:secret-password@db.example.test:5432/postgres';
const TLS_KEYS = ['NODE_ENV', 'DATABASE_SSL_CA', 'DATABASE_SSL_REJECT_UNAUTHORIZED'] as const;
const sslOf = (pool: Pool) => (pool as unknown as { options: { ssl?: unknown } }).options.ssl;

// The payment pools sent production traffic with { rejectUnauthorized: false } or no TLS options at all,
// and had no 'error' listener, so a dropped idle connection ended the process.
describe('payment database pools', () => {
  const saved: Record<string, string | undefined> = {};
  const pools: Pool[] = [];
  const pool = (create: () => Pool) => { const created = create(); pools.push(created); return created; };
  const both = () => [
    pool(() => createPaymentEventPool(URL)),
    pool(() => new PaymentOwnerStore(URL).databasePool!),
  ];

  beforeEach(() => { for (const key of TLS_KEYS) { saved[key] = process.env[key]; delete process.env[key]; } });
  afterEach(async () => {
    for (const key of TLS_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    await Promise.all(pools.splice(0).map((created) => created.end()));
    jest.restoreAllMocks();
  });

  it('verifies the database certificate in production, trusting DATABASE_SSL_CA', () => {
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_SSL_CA = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    for (const created of both()) {
      expect(sslOf(created)).toEqual({ rejectUnauthorized: true, ca: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----' });
    }
  });

  it('skips verification only on the explicit opt-out, and sets no TLS options outside production', () => {
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = 'false';
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const created of both()) expect(sslOf(created)).toEqual({ rejectUnauthorized: false });

    process.env.NODE_ENV = 'test';
    for (const created of both()) expect(sslOf(created)).toBeUndefined();
  });

  it('logs an idle-client error without the connection string instead of crashing', () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const created of both()) {
      expect(() => created.emit('error', Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' }))).not.toThrow();
    }
    expect(logged).toHaveBeenCalledTimes(2);
    for (const [line] of logged.mock.calls) {
      expect(JSON.parse(String(line))).toMatchObject({ type: 'apicenter_postgres_pool_error', code: '57P01' });
      expect(String(line)).not.toContain('secret-password');
    }
  });
});
