import { z } from 'zod';
import type { Pool } from 'pg';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

const base = { source: z.string().uuid(), evidence: z.string().trim().min(3).max(400) };
const command = z.strictObject({
  actor: z.string().email(),
  item: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('policy'), ...base, bps: z.number().int().min(0).max(10000), fixed: z.number().int().safe().nonnegative() }),
    z.strictObject({ kind: z.enum(['reserve','release','refund','dispute','recovery','processing_fee','manual_payout']),
      ...base, resourceId: z.string().min(1).max(200), amount: z.number().int().safe().positive() }),
    z.strictObject({ kind: z.literal('decision'), id: z.string().uuid(), approve: z.boolean() }),
  ]),
});

export async function financeConsole(pool: Pool | undefined, ctx: PaymentContext, operator: boolean, body?: unknown) {
  if (!pool || ctx.consumerServiceId !== 'console') throw new PayMongoError('Console required',403,'FORBIDDEN');
  const scope = [ctx.environment, ctx.projectId];
  if (body !== undefined) {
    const parsed = command.safeParse(body);
    if (!operator || !parsed.success) throw new PayMongoError('Invalid review request',400,'INVALID_FINANCE_REQUEST');
    const { actor,item } = parsed.data;
    try {
      if (item.kind === 'decision') {
        await pool.query('SELECT shared_payment.finance_decide($1,$2,$3,$4,$5)', [...scope,actor,item.id,item.approve]);
      } else {
        await pool.query('SELECT shared_payment.finance_propose($1,$2,$3,$4)', [...scope,actor,item]);
      }
    } catch {
      throw new PayMongoError('Check the payment, amount and independent reviewer. Refresh before retrying.',409,'FINANCE_REVIEW_FAILED');
    }
  }
  const result = await pool.query(`
    WITH journal AS (
      SELECT coalesce(sum(delta),0) AS net,
        coalesce(sum(delta) FILTER(WHERE kind='settlement'),0) AS settled,
        coalesce(-sum(delta) FILTER(WHERE kind IN ('reserve','release')),0) AS reserved,
        coalesce(-sum(delta) FILTER(WHERE kind IN ('commission','processing_fee')),0) AS fees,
        coalesce(-sum(delta) FILTER(WHERE kind IN ('refund','dispute','recovery')),0) AS losses,
        coalesce(-sum(delta) FILTER(WHERE kind='manual_payout'),0) AS manual
      FROM shared_payment.finance_entries WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent'
    ), payouts AS (
      SELECT coalesce(sum(net+fee) FILTER(WHERE status='paid'),0) AS sent,
        coalesce(sum(net+fee) FILTER(WHERE status NOT IN ('failed','paid')),0) AS transit
      FROM shared_payment.payouts WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent'
    ), obligations AS (
      SELECT coalesce(sum(amount),0) AS committed FROM shared_payment.payout_allocations
      WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent' AND NOT template AND status IN ('held','released')
    ), payments AS (
      SELECT coalesce(sum(amount_minor),0) AS gross FROM shared_payment.resource_owners
      WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent' AND currency='PHP'
        AND resource_type='payment' AND status IN ('paid','refunded','partially_refunded')
    ), requests AS (
      SELECT * FROM shared_payment.finance_requests WHERE environment=$1 AND project_id=$2
    )
    SELECT code,gross::text,settled::text,(gross-settled)::text AS unreconciled,reserved::text,fees::text,
      losses::text,committed::text,transit::text,(sent+manual)::text AS disbursed,
      (journal.net-sent-transit-committed)::text AS balance,
      (SELECT json_build_object('bps',bps,'fixed',fixed::text) FROM requests WHERE approved AND kind='policy'
       ORDER BY reviewed_at DESC LIMIT 1) AS policy,
      CASE WHEN $3 THEN (SELECT coalesce(json_agg(d),'[]') FROM (
        SELECT i.dispute_id,i.status,i.amount::text,i.currency,p.resource_id FROM shared_payment.dispute_inbox i
        LEFT JOIN shared_payment.resource_owners p ON p.resource_type='payment' AND p.environment=i.environment
          AND p.merchant_account_id='parent' AND p.provider_resource_id=i.provider_payment_id
        WHERE i.environment=$1 AND (p.project_id=$2 OR p.project_id IS NULL)
        ORDER BY i.received_at DESC LIMIT 50
      ) d) ELSE '[]'::json END AS disputes,
      CASE WHEN $3 THEN (SELECT coalesce(json_agg(q),'[]') FROM (
        SELECT id,kind,amount::text,fee::text,bps,fixed::text,evidence,requested_by,resource_id,approved,reviewed_by
        FROM requests ORDER BY (approved IS NULL) DESC,created_at DESC LIMIT 100
      ) q) ELSE '[]'::json END AS requests
    FROM shared_payment.project_codes CROSS JOIN journal CROSS JOIN payouts CROSS JOIN payments CROSS JOIN obligations
    WHERE project_id=$2`, [...scope,operator]);
  if (!result.rows.length) throw new PayMongoError('Project code missing',409,'PROJECT_CODE_MISSING');
  return result.rows[0];
}
