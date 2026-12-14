import type { Pool } from 'pg';
import { z } from 'zod';
import { paymongoRequest, isMockMode } from './paymongo-client';
import { PaymentOwnerStore } from './payment-owner-store';

const page = z.object({
  data: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), type: z.string(), attributes: z.record(z.string(), z.unknown()) })),
  has_more: z.boolean().optional(),
});

async function* pages(path: string, get: typeof paymongoRequest) {
  const seen = new Set<string>();
  let cursor = '';
  for (let index = 0; index < 500; index++) {
    const result = page.parse(await get(path + '?limit=20' + (cursor ? '&after=' + cursor : '')));
    yield* result.data;
    if (result.has_more === false || (!result.has_more && result.data.length < 20)) return;
    const last = result.data.at(-1);
    if (!last || seen.has(last.id)) throw new Error('Invalid settlement pagination');
    cursor = last.id;
    seen.add(cursor);
  }
  throw new Error('Settlement scan incomplete');
}

const transaction = z.object({
  payment_id: z.string().startsWith('pay_'), currency: z.literal('PHP'), livemode: z.literal(true),
  amount: z.number().int().safe(), fee: z.number().int().safe().nonnegative().optional(),
  net_amount: z.number().int().safe(), payout_id: z.string(),
});

export async function syncSettlements(pool: Pool, get = paymongoRequest) {
  const totals = { deposits: 0, staged: 0, repeated: 0, unmatched: 0, review: 0 };
  for await (const payout of pages('/payouts', get)) {
    if (payout.attributes.status !== 'deposited' || payout.attributes.currency !== 'PHP') continue;
    const timestamp = Number(payout.attributes.status_updated_at ?? payout.attributes.updated_at);
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new Error('Missing settlement date');
    totals.deposits++;
    for await (const row of pages('/payouts/' + payout.id + '/transactions', get)) {
      const kind = row.type === 'payment' ? 'settlement' : row.type;
      const parsed = transaction.safeParse(row.attributes);
      if (!parsed.success || !['settlement','dispute','refund'].includes(kind) || parsed.data.payout_id !== payout.id) {
        totals.review++;
        continue;
      }
      const tx = parsed.data;
      const found = await pool.query(`SELECT project_id,resource_id,amount_minor FROM shared_payment.resource_owners
        WHERE environment='live' AND merchant_account_id='parent' AND resource_type='payment'
          AND provider_resource_id=$1 AND currency='PHP'`, [tx.payment_id]);
      if (found.rows.length !== 1) { totals.unmatched++; continue; }
      const payment = found.rows[0];
      const fee = kind === 'settlement' ? tx.fee ?? 0 : 0;
      if (tx.amount === 0 || (kind === 'settlement' && (tx.amount !== Number(payment.amount_minor)
        || tx.amount - fee !== tx.net_amount)) || (kind !== 'settlement' && tx.net_amount >= 0)) {
        totals.review++;
        continue;
      }
      const item = { kind, source: row.id, resourceId: payment.resource_id, amount: Math.abs(tx.amount), fee,
        effective: new Date(timestamp * 1000).toISOString(), evidence: 'PayMongo ' + payout.id + ' / ' + row.id };
      const result = await pool.query("SELECT shared_payment.finance_propose('live',$1,'paymongo-import',$2) AS id",
        [payment.project_id, item]);
      if (result.rows[0].id) totals.staged++;
      else totals.repeated++;
    }
  }
  return totals;
}

if (require.main === module) {
  const pool = PaymentOwnerStore.getInstance().databasePool;
  if (!pool || process.env.PAYMENT_PROVIDER_MODE !== 'live' || isMockMode()) throw new Error('Live payment database required');
  syncSettlements(pool).then(async result => {
    await pool.query('SELECT shared_payment.refresh_statements()');
    console.log(JSON.stringify(result));
  }).catch(() => {
    console.error('Payment settlement scan failed');
    process.exitCode = 1;
  }).finally(() => pool.end());
}
