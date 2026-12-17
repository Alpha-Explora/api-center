import type { Pool, PoolClient } from 'pg';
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

export async function refreshAvailability(pool: Pool, get = paymongoRequest) {
  const pending = await pool.query(`SELECT p.project_id,p.resource_id,p.provider_resource_id,p.amount_minor
    FROM shared_payment.resource_owners p JOIN shared_payment.payment_prices s USING(environment,project_id,resource_id)
    LEFT JOIN shared_payment.marketplace_policies m ON s.policy->>'id'=m.policy_id::text
    LEFT JOIN shared_payment.settlement_expectations x USING(project_id,resource_id)
    WHERE (m.policy_id IS NOT NULL OR s.policy#>'{rules,revenue}' IS NOT NULL) AND p.environment='live' AND p.resource_type='payment' AND p.merchant_account_id='parent'
      AND p.currency='PHP' AND p.status='paid' AND p.provider_resource_id ~ '^pay_[a-zA-Z0-9_-]+$'
      AND NOT EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment='live'
        AND e.project_id=p.project_id AND e.resource_id=p.resource_id AND e.kind='settlement')
    ORDER BY x.checked_at NULLS FIRST,p.created_at LIMIT 100`);
  let overdue = 0;
  for (const row of pending.rows) {
    const {data} = await get('/payments/'+row.provider_resource_id);
    const a = data?.attributes;
    if (data?.id!==row.provider_resource_id || !a?.livemode || a.currency!=='PHP' || a.amount!==Number(row.amount_minor)
      || !Number.isSafeInteger(a.available_at) || a.available_at<=0) continue;
    await pool.query(`INSERT INTO shared_payment.settlement_expectations(project_id,resource_id,available_at)
      VALUES ($1,$2,to_timestamp($3)) ON CONFLICT(project_id,resource_id)
      DO UPDATE SET available_at=excluded.available_at,checked_at=now()`,[row.project_id,row.resource_id,a.available_at]);
    if (a.available_at*1000 < Date.now()-86400000) overdue++;
  }
  if (overdue) console.error(JSON.stringify({severity:'WARNING',event:'overdue_settlements',overdue}));
  return overdue;
}

export type PendingReviews = { projectId: string; payee: number; project: number; beneficiary: number; oldestAt: string; nextExpiryAt: string | null };

export async function pendingReviews(pool: Pool | PoolClient): Promise<PendingReviews[]> {
  const unapproved = (column: string) => `NOT EXISTS(SELECT FROM shared_payment.payout_pilots a WHERE a.request_id=${column}
    AND a.revoked_at IS NULL AND a.payout_id IS NULL AND a.expires_at>now())`;
  const result = await pool.query(`SELECT project_id AS "projectId",
      count(*) FILTER (WHERE kind='payee')::int AS payee,count(*) FILTER (WHERE kind='project')::int AS project,
      count(*) FILTER (WHERE kind='beneficiary')::int AS beneficiary,min(waiting_since) AS "oldestAt",min(expires_at) AS "nextExpiryAt"
    FROM (
      SELECT r.project_id,'payee' AS kind,r.created_at AS waiting_since,r.expires_at
      FROM shared_payment.payee_cashout_requests r JOIN shared_payment.payees p ON p.id=r.payee_id AND p.project_id=r.project_id
      WHERE p.environment='live' AND r.payout_id IS NULL AND r.rejected_by IS NULL AND r.expires_at>now()
        AND r.fingerprint=shared_payment.pilot_fingerprint(p) AND ${unapproved('r.approval_id')}
      UNION ALL
      SELECT w.project_id,'project',a.created_at,NULL
      FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a ON a.id=w.allocation_id AND a.project_id=w.project_id
      WHERE a.environment='live' AND a.status='released' AND w.rejected_by IS NULL AND ${unapproved('w.approval_id')}
      UNION ALL
      SELECT b.project_id,'beneficiary',b.requested_at,NULL
      FROM shared_payment.project_beneficiaries b
      WHERE b.environment='live' AND b.approved IS NULL AND b.retired_at IS NULL
    ) waiting GROUP BY project_id ORDER BY project_id`);
  return result.rows;
}

export async function syncSettlements(pool: Pool | PoolClient, get = paymongoRequest, depositId?:string) {
  const totals = { deposits: 0, reconciled: 0, staged: 0, repeated: 0, unmatched: 0, review: 0 };
  const deposits = depositId ? page.parse({data:[(await get('/payouts/'+depositId)).data]}).data : pages('/payouts',get);
  for await (const payout of deposits) {
    if (depositId && (payout.id!==depositId || payout.type!=='payout' || payout.attributes.status!=='deposited')) {
      throw new Error('Deposit could not be verified');
    }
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
      const found = await pool.query(`SELECT p.project_id,p.resource_id,p.amount_minor,
        EXISTS(SELECT FROM shared_payment.payment_prices s LEFT JOIN shared_payment.marketplace_policies m
          ON s.policy->>'id'=m.policy_id::text AND m.auto_reconcile
          WHERE (m.auto_reconcile OR s.policy#>>'{rules,revenue,autoReconcile}'='true') AND s.environment='live' AND s.project_id=p.project_id AND s.resource_id=p.resource_id) AS automatic
        FROM shared_payment.resource_owners p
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
      const automatic = payment.automatic && row.type==='payment' && tx.fee!==undefined
        && /^pay_[a-zA-Z0-9_-]+$/.test(tx.payment_id);
      const client = automatic && !('release' in pool) ? await pool.connect() : undefined;
      const db=client??pool;
      try {
        if (client) await client.query('BEGIN');
        const result = await db.query("SELECT shared_payment.finance_propose('live',$1,'paymongo-import',$2) AS id",
          [payment.project_id, item]);
        const id=result.rows[0].id;
        let posted=false;
        if (id && automatic) {
          const {data} = await get('/payments/'+tx.payment_id);
          const a = data?.attributes;
          if (data?.id===tx.payment_id && a?.livemode===true && a.status==='paid' && a.currency==='PHP'
            && a.payout===payout.id && a.amount===tx.amount && a.fee===fee && a.net_amount===tx.net_amount) {
            const decision=await db.query('SELECT shared_payment.reconcile_marketplace($1,$2) AS posted',
              [payment.project_id,id]);
            posted=decision.rows[0].posted;
          }
        }
        if (client) await client.query('COMMIT');
        if (posted) totals.reconciled++;
        else if (id) totals.staged++;
        else totals.repeated++;
      } catch (error) {
        if (client) await client.query('ROLLBACK');
        throw error;
      } finally {
        client?.release();
      }
    }
  }
  return totals;
}

if (require.main === module) {
  const pool = PaymentOwnerStore.getInstance().databasePool;
  if (!pool || process.env.PAYMENT_PROVIDER_MODE !== 'live' || isMockMode()) throw new Error('Live payment database required');
  syncSettlements(pool).then(async result => {
    await pool.query('SELECT shared_payment.refresh_statements()');
    const overdue = await refreshAvailability(pool);
    const weekly=await pool.query('SELECT shared_payment.prepare_weekly_cashouts() AS count');
    const prepared=await pool.query('SELECT shared_payment.prepare_project_withdrawals() AS count');
    const reviews=await pendingReviews(pool);
    if (reviews.length) console.log(JSON.stringify({severity:'NOTICE',event:'withdrawal_reviews_pending',projects:reviews}));
    console.log(JSON.stringify({...result,overdue,weekly:weekly.rows[0].count,prepared:prepared.rows[0].count,
      reviews:reviews.length}));
  }).catch(() => {
    console.error('Payment settlement scan failed');
    process.exitCode = 1;
  }).finally(() => pool.end());
}
