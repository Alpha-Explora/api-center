import { z } from 'zod';
import { pricingRules, revenueRules } from './pricing';
import type { Pool } from 'pg';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

const base = { source: z.string().uuid(), evidence: z.string().trim().min(3).max(400) };
const command = z.strictObject({
  actor: z.string().email(),
  projectProposal:z.boolean().optional(),
  item: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('policy'), ...base, rules: pricingRules.optional(), bps: z.number().int().min(0).max(10000), fixed: z.number().int().safe().nonnegative() }),
    z.strictObject({ kind: z.enum(['reserve','release','refund','dispute','recovery','processing_fee','manual_payout']),
      ...base, resourceId: z.string().min(1).max(200), amount: z.number().int().safe().positive() }),
    z.strictObject({kind:z.literal('beneficiary'),...base,payeeId:z.string().regex(/^pye_[A-Za-z0-9]+$/)}),
    z.strictObject({kind:z.literal('beneficiaryDecision'),id:z.string().uuid(),approve:z.boolean()}),
    z.strictObject({kind:z.literal('projectCommission'),...base,commission:revenueRules.shape.commission,overrides:revenueRules.shape.overrides}),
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
      if (parsed.data.projectProposal && !['beneficiary','projectCommission'].includes(item.kind)) throw new Error('Invalid proposal');
      if (item.kind==='beneficiary' || item.kind==='beneficiaryDecision') {
        const args=item.kind==='beneficiary'?[item.source,item.payeeId,item.evidence,null]:[item.id,null,null,item.approve];
        await pool.query('SELECT shared_payment.review_beneficiary($1,$2,$3,$4,$5,$6,$7)',[...scope,actor,...args]);
      } else if (item.kind==='projectCommission') {
        await pool.query('SELECT shared_payment.propose_project_commission($1,$2,$3,$4)',[...scope,actor,item]);
      } else if (item.kind === 'decision') {
        await pool.query('SELECT shared_payment.finance_decide($1,$2,$3,$4,$5)', [...scope,actor,item.id,item.approve]);
      } else {
        await pool.query('SELECT shared_payment.finance_propose($1,$2,$3,$4)', [...scope,actor,item]);
      }
      if (parsed.data.projectProposal) operator=false;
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
      SELECT coalesce(sum(net+fee-sponsored_fee) FILTER(WHERE status='paid'),0) AS sent,
        coalesce(sum(net+fee-sponsored_fee) FILTER(WHERE status NOT IN ('failed','paid')),0) AS transit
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
    SELECT (SELECT coalesce(json_agg(summary),'[]') FROM (
      SELECT a.payee_id AS "payeeId",count(*)::int AS payments,sum(a.amount)::text AS proceeds,
        sum((a.revenue_price->>'share')::bigint)::text AS gross,
        sum(round((a.revenue_price->>'share')::numeric*(rate.terms->>'bps')::int/10000)
          +(rate.terms->>'fixed')::bigint)::text AS commission
      FROM shared_payment.payout_allocations a
      CROSS JOIN LATERAL (SELECT coalesce(a.revenue_price#>'{rules,revenue,overrides}'->a.payee_id,
        a.revenue_price#>'{rules,revenue,commission}') AS terms) rate
      WHERE a.environment=$1 AND a.project_id=$2 AND a.merchant_account_id='parent' AND a.payment_id IS NOT NULL
        AND a.revenue_price IS NOT NULL AND NOT a.template AND a.status<>'cancelled'
      GROUP BY a.payee_id ORDER BY sum(a.amount) DESC,a.payee_id LIMIT 100) summary) AS "revenueByPayee",
      (SELECT coalesce(json_agg(r),'[]') FROM (
      SELECT t.request_id AS "withdrawalId",false AS "projectWithdrawal",t.weekly_period IS NOT NULL AS sponsored,
        t.payee_id AS "payeeId",t.gross::text AS amount,t.expires_at AS "expiresAt"
      FROM shared_payment.payee_cashout_requests t JOIN shared_payment.payees p ON p.id=t.payee_id
      WHERE $1='live' AND t.project_id=$2 AND t.payout_id IS NULL AND t.expires_at>now()
        AND t.rejected_by IS NULL AND t.fingerprint=shared_payment.pilot_fingerprint(p)
      UNION ALL
      SELECT w.request_id,true,false,a.payee_id,a.amount::text,NULL::timestamptz
      FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a ON a.id=w.allocation_id
      WHERE $1='live' AND w.project_id=$2 AND a.project_id=$2 AND a.status='released' AND w.rejected_by IS NULL
      ORDER BY "expiresAt" NULLS FIRST LIMIT 100) r) AS cashouts,
      (SELECT coalesce(json_agg(b),'[]') FROM (
      SELECT d.id,d.payee_id AS "payeeId",p.legal_name AS name,right(p.destination->>'accountNumber',4) AS last4,
        d.evidence,d.requested_by AS requester,d.approved,shared_payment.pilot_fingerprint(p)=d.fingerprint AS valid
      FROM shared_payment.project_beneficiaries d JOIN shared_payment.payees p
        ON p.id=d.payee_id AND p.environment=d.environment AND p.project_id=d.project_id
      WHERE d.environment=$1 AND d.project_id=$2 AND d.approved IS NOT FALSE AND d.retired_at IS NULL
      ORDER BY d.requested_at DESC) b) AS beneficiaries,
      (SELECT coalesce(-sum(delta),0)::text FROM shared_payment.finance_entries WHERE environment=$1
      AND project_id=$2 AND merchant_account_id='parent' AND kind='commission') AS commission,
      (SELECT coalesce(-sum(delta),0)::text FROM shared_payment.finance_entries WHERE environment=$1
      AND project_id=$2 AND merchant_account_id='parent' AND kind='processing_fee') AS processing,
      (SELECT json_build_object('id',a.request_id,'payeeId',a.payee_id,'gross',a.gross,
      'sponsored',EXISTS(SELECT FROM shared_payment.payee_cashout_requests r WHERE r.approval_id=a.request_id AND r.weekly_period IS NOT NULL),
      'holdException',a.testing_window IS NOT NULL,'expiresAt',a.expires_at,'last4',right(p.destination->>'accountNumber',4),
      'valid',shared_payment.pilot_fingerprint(p)=a.fingerprint)
      FROM shared_payment.payout_pilots a JOIN shared_payment.payees p ON p.id=a.payee_id AND p.project_id=a.project_id
        AND p.environment='live' WHERE $1='live' AND a.project_id=$2 AND a.payout_id IS NULL AND a.revoked_at IS NULL
        AND a.expires_at>now() LIMIT 1) AS pilot,code,gross::text,settled::text,(gross-settled)::text AS unreconciled,reserved::text,fees::text,
      losses::text,committed::text,transit::text,(sent+manual)::text AS disbursed,
      (journal.net-sent-transit-committed)::text AS balance,
      shared_payment.pricing_at($1,$2,clock_timestamp()) AS policy,shared_payment.earnings_balance($1,$2) AS earnings,
      (SELECT coalesce(json_agg(t),'[]') FROM (SELECT to_char(period,'YYYY-MM') AS month,totals
        FROM shared_payment.monthly_statements WHERE environment=$1 AND project_id=$2 ORDER BY period DESC LIMIT 12) t) AS statements,
      CASE WHEN $3 THEN (SELECT coalesce(json_agg(t),'[]') FROM (
        SELECT c.code,coalesce(p.snapshot->>'paymentMethod','unknown') AS method,
          sum(p.amount_minor)::text AS gross,coalesce(sum(j.fee),0)::text AS processing,
          coalesce(sum(j.commission),0)::text AS commission,count(*)::int AS payments,
          count(*) FILTER(WHERE j.settled IS NULL)::int AS pending,
          count(*) FILTER(WHERE j.refunded)::int AS refunds, count(*) FILTER(WHERE j.disputed)::int AS disputes
        FROM shared_payment.resource_owners p JOIN shared_payment.project_codes c USING(project_id)
        LEFT JOIN (SELECT project_id,resource_id,-sum(delta) FILTER(WHERE kind='processing_fee') AS fee,
          -sum(delta) FILTER(WHERE kind='commission') AS commission,sum(delta) FILTER(WHERE kind='settlement') AS settled,
          bool_or(kind='refund') AS refunded,bool_or(kind='dispute') AS disputed FROM shared_payment.finance_entries
          WHERE environment=$1 AND merchant_account_id='parent' GROUP BY project_id,resource_id) j USING(project_id,resource_id)
        WHERE p.environment=$1 AND p.resource_type='payment' AND p.merchant_account_id='parent' AND p.currency='PHP'
          AND p.status IN ('paid','refunded','partially_refunded') GROUP BY 1,2 ORDER BY 1,2
      ) t) ELSE '[]'::json END AS portfolio,
      CASE WHEN $3 THEN (SELECT coalesce(json_agg(d),'[]') FROM (
        SELECT i.dispute_id,i.status,i.amount::text,i.currency,p.resource_id FROM shared_payment.dispute_inbox i
        LEFT JOIN shared_payment.resource_owners p ON p.resource_type='payment' AND p.environment=i.environment
          AND p.merchant_account_id='parent' AND p.provider_resource_id=i.provider_payment_id
        WHERE i.environment=$1 AND (p.project_id=$2 OR p.project_id IS NULL)
        ORDER BY i.received_at DESC LIMIT 50
      ) d) ELSE '[]'::json END AS disputes,
      CASE WHEN $3 THEN (SELECT coalesce(json_agg(q),'[]') FROM (
        SELECT id,kind,amount::text,fee::text,bps,fixed::text,rules,evidence,requested_by,resource_id,approved,reviewed_by
        FROM requests ORDER BY (approved IS NULL) DESC,created_at DESC LIMIT 100
      ) q) ELSE '[]'::json END AS requests
    FROM shared_payment.project_codes CROSS JOIN journal CROSS JOIN payouts CROSS JOIN payments CROSS JOIN obligations
    WHERE project_id=$2`, [...scope,operator]);
  if (!result.rows.length) throw new PayMongoError('Project code missing',409,'PROJECT_CODE_MISSING');
  return result.rows[0];
}
