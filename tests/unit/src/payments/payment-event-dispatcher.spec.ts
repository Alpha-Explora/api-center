import type { Pool } from 'pg';
import { drainPaymentEventOutbox, publishPaymentEventByKey } from '../../../../apps/payments/src/events/paymentEventDispatcher';

/** A pool that records each statement and answers claims with the given rows. */
function fakePool(claimed: Array<Record<string, unknown>>) {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const pool = {
    query: jest.fn(async (sql: string, values: unknown[] = []) => {
      statements.push({ sql, values });
      if (/SET status = 'processing'/.test(sql)) return { rows: claimed, rowCount: claimed.length };
      if (/COUNT\(\*\)/.test(sql)) return { rows: [{ pending: 0, processing: 0, quarantined: 0, oldest_pending_seconds: 0 }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }),
  };
  return { pool: pool as unknown as Pool, statements };
}

const event = { id: 'row-1', environment: 'test', provider: 'paymongo', providerEventId: 'evt_1', eventType: 'payment.intent.paid',
  aggregateType: 'intent', aggregateId: 'pi_1', attempts: 1, maxAttempts: 8, claimToken: 'claim-1' };
const logger = { error: jest.fn(), log: jest.fn() };
const publish = jest.fn(async () => ({ published: true, messageId: 'msg-1' }));

describe('payment event dispatcher (audit findings)', () => {
  beforeEach(() => jest.clearAllMocks());

  // A paid webhook waited on a count over the whole outbox before PayMongo got its answer.
  it('publishes only the event a webhook queued, without claiming others or reading queue statistics', async () => {
    const { pool, statements } = fakePool([event]);
    await expect(publishPaymentEventByKey({ pool, publish, logger,
      key: { environment: 'test', provider: 'paymongo', providerEventId: 'evt_1' } }))
      .resolves.toEqual({ claimed: 1, published: 1, failed: 0 });
    expect(publish).toHaveBeenCalledWith(event);
    const claim = statements.find((statement) => /SET status = 'processing'/.test(statement.sql))!;
    expect(claim.sql).toMatch(/provider_event_id = \$3/);
    expect(claim.values).toEqual(['test', 'paymongo', 'evt_1']);
    expect(statements.some((statement) => /COUNT\(\*\)/.test(statement.sql))).toBe(false);
    expect(statements.some((statement) => /LIMIT \$1/.test(statement.sql))).toBe(false);
  });

  it('leaves the event to the scheduled job when it is not ready to claim', async () => {
    const { pool } = fakePool([]);
    await expect(publishPaymentEventByKey({ pool, publish, logger,
      key: { environment: 'test', provider: 'paymongo', providerEventId: 'evt_missing' } }))
      .resolves.toEqual({ claimed: 0, published: 0, failed: 0 });
    expect(publish).not.toHaveBeenCalled();
  });

  it('reads queue statistics only when asked, and then only over unpublished rows', async () => {
    const inline = fakePool([event]);
    await drainPaymentEventOutbox({ pool: inline.pool, publish, logger, stats: false });
    expect(inline.statements.some((statement) => /COUNT\(\*\)/.test(statement.sql))).toBe(false);

    const job = fakePool([event]);
    await drainPaymentEventOutbox({ pool: job.pool, publish, logger });
    const stats = job.statements.find((statement) => /COUNT\(\*\)/.test(statement.sql))!;
    expect(stats.sql).toMatch(/WHERE status IN \('pending', 'processing', 'quarantined'\)/);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('apicenter_payment_outbox_metric'));
  });
});
