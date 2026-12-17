import type { Pool } from 'pg';
import { z } from 'zod';
import { PayMongoError } from './payment-errors';
import type { PaymentContext } from './payment-owner-store';
import { expectedDepositAt, payoutWeekdays } from './payout-schedule';

const withdrawal = z.strictObject({
  payeeId: z.string().regex(/^pye_[a-zA-Z0-9]+$/),
  amount: z.number().int().min(10000).max(5000000),
  requestId: z.string().uuid(),
});
const page = z.strictObject({ cursor: z.string().min(1).max(200).optional() });

export async function earnings(pool: Pool | undefined, ctx: PaymentContext, path: string, query: unknown, input?: unknown) {
  if (!pool) throw new PayMongoError('Database required', 503, 'STORAGE_REQUIRED');
  const scope = [ctx.environment, ctx.projectId];
  if (path === '/payments/earnings') {
    const result = await pool.query('SELECT shared_payment.earnings_balance($1,$2) AS balance', scope);
    return result.rows[0].balance;
  }
  if (path.startsWith('/payments/withdrawal-eligibility/')) {
    if(ctx.environment!=='live') throw new PayMongoError('Live only',400,'LIVE_REQUIRED');
    const payeeId=path.split('/').at(-1);
    const {rows}=await pool.query(`SELECT p.status='active' AND p.verified_at<=now() AND p.destination IS NOT NULL
      AND coalesce(p.destination_hold_until,now())<=now() AS verified,
      s.on_demand_minimum,s.on_demand_daily_cap,s.minimum_payout,s.transfer_fee,s.cash_out_fee_bearer,
      s.sponsored_weekday,s.sponsored_hour,s.sponsor_limit,s.scheduled_fee_bearer,
      (SELECT shared_payment.earnings_balance('live',$1)) AS balance,
      EXISTS(SELECT FROM shared_payment.project_beneficiaries WHERE project_id=$1 AND environment='live'
        AND approved AND retired_at IS NULL AND payee_id=$2) AS corporate,
      EXISTS(SELECT FROM shared_payment.payee_cashout_requests WHERE project_id=$1 AND payee_id=$2
        AND payout_id IS NULL AND rejected_by IS NULL AND expires_at>now()) AS pending,
      EXISTS(SELECT FROM shared_payment.payee_adjustments WHERE payee_id=$2 AND payout_id IS NULL AND voided_at IS NULL) AS adjustments,
      (SELECT coalesce(sum(gross),0) FROM shared_payment.payouts WHERE project_id=$1 AND payee_id=$2
        AND trigger='cash_out' AND environment='live' AND status<>'failed'
        AND (created_at AT TIME ZONE 'Asia/Manila')::date=(now() AT TIME ZONE 'Asia/Manila')::date) AS used,
      (SELECT coalesce(sum(a.amount),0) FROM shared_payment.payout_allocations a
        WHERE a.environment='live' AND a.project_id=$1 AND a.payee_id=$2 AND a.merchant_account_id='parent'
          AND NOT a.template AND a.resource_type<>'earnings' AND a.status='released'
          AND coalesce(a.held_at,a.created_at)<=now()-s.settlement_hold_days*interval '24 hours'
          AND EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment='live' AND e.project_id=$1
            AND e.merchant_account_id='parent' AND e.resource_id=a.payment_id AND e.kind='settlement' AND e.effective_at<=now())) AS proceeds
      FROM shared_payment.payees p JOIN shared_payment.project_payout_settings s USING(environment,project_id)
      WHERE p.project_id=$1 AND p.environment='live' AND p.id=$2 AND p.organization_id=$3`,[ctx.projectId,payeeId,ctx.tribeId]);
    const r=rows[0];
    if (!r) throw new PayMongoError('Unknown payee or payout settings',404,'NOT_FOUND');
    const fee=Number(r.transfer_fee);
    const payeeFee=r.cash_out_fee_bearer==='payee'?fee:0;
    const minimumGross=Math.max(10000,Number(r.on_demand_minimum),Number(r.minimum_payout)+payeeFee);
    const remaining=Math.max(0,Number(r.on_demand_daily_cap)-Number(r.used));
    const available=r.corporate?Math.max(0,Number(r.balance.available)-(fee-payeeFee)):Number(r.proceeds);
    const reason=!r.on_demand_minimum?'disabled':!r.verified?'destination_unavailable'
      :r.corporate && !r.balance.beneficiary?.valid?'approval_required'
      :r.pending || (r.corporate && r.balance.reserved!=='0')?'open_request'
      :r.adjustments?'adjustments':remaining<minimumGross?'daily_cap'
      :available<minimumGross?'below_minimum':null;
    return {payeeId,kind:r.corporate?'project':'merchant',currency:'PHP',minimumGross,minimumNet:Number(r.minimum_payout),
      transferFee:fee,recipientFee:payeeFee,remainingDailyCap:remaining,available:String(available),reason,
      weekly:!r.corporate && r.sponsored_weekday && r.scheduled_fee_bearer==='platform' && Number(r.sponsor_limit)>=fee
        ? {weekday:r.sponsored_weekday,hour:r.sponsored_hour,minimumGross:Math.max(10000,Number(r.on_demand_minimum),Number(r.minimum_payout))}:null};
  }
  const payeeRequest=path==='/payments/payee-withdrawals';
  if (payeeRequest && ctx.environment!=='live') throw new PayMongoError('Live only',400,'LIVE_REQUIRED');
  if (input !== undefined) {
    const parsed = withdrawal.safeParse(input);
    if (!parsed.success || ctx.environment !== 'live' || (!payeeRequest && path !== '/payments/earnings/withdrawals')) {
      throw new PayMongoError('Live withdrawal requires a payee ID, request UUID and gross PHP centavos',400,'INVALID_WITHDRAWAL');
    }
    const { payeeId, amount, requestId } = parsed.data;
    try {
      if(payeeRequest) {
        await pool.query('SELECT shared_payment.request_payee_cashout($1,$2,$3,$4,$5,$6)',
          [ctx.projectId,ctx.tribeId,ctx.consumerServiceId,payeeId,amount,requestId]);
        return {requestId};
      }
      const result = await pool.query('SELECT shared_payment.request_earnings($1,$2,$3,$4,$5,$6) AS "allocationId"',
        [ctx.projectId, ctx.tribeId, ctx.consumerServiceId, payeeId, amount, requestId]);
      return { requestId, allocationId: result.rows[0].allocationId };
    } catch (error) {
      if (!['P0001','P0002'].includes((error as {code:string}).code)) throw error;
      throw new PayMongoError(payeeRequest?'Check verified merchant, previous requests and settled whole shares':'Check approved project beneficiary, cash-out limits, available earnings, holds and request ID',409,'WITHDRAWAL_UNAVAILABLE');
    }
  }
  const parsed = page.safeParse(query);
  if (!parsed.success) throw new PayMongoError('Invalid cursor',400,'INVALID_CURSOR');
  if (payeeRequest) {
    const result=await pool.query(`SELECT r.request_id AS "requestId",r.payee_id AS "payeeId",r.gross::text AS amount,
      r.expires_at AS "expiresAt",r.payout_id AS "payoutId",
      r.weekly_period IS NOT NULL AS sponsored,
      coalesce(p.status,CASE WHEN r.rejected_by IS NOT NULL THEN 'rejected' WHEN r.expires_at<=now() THEN 'expired'
        WHEN a.expires_at>now() AND a.revoked_at IS NULL THEN 'approved' ELSE 'requested' END) AS status
      FROM shared_payment.payee_cashout_requests r LEFT JOIN shared_payment.payout_pilots a ON a.request_id=r.approval_id
      LEFT JOIN shared_payment.payouts p
        ON p.id=r.payout_id AND p.project_id=r.project_id AND p.environment='live'
      WHERE r.project_id=$1 AND r.request_id::text>$2 ORDER BY r.request_id::text LIMIT 101`,[ctx.projectId,parsed.data.cursor??'']);
    return {records:result.rows.slice(0,100),...(result.rows.length>100?{nextCursor:result.rows[99].requestId}:{})};
  }
  const withdrawals = path === '/payments/earnings/withdrawals';
  const result = await pool.query(withdrawals ? `
    SELECT a.id AS "allocationId", w.request_id AS "requestId", a.payee_id AS "payeeId",
      a.amount::text, a.status,
      CASE WHEN w.rejected_by IS NOT NULL THEN 'rejected' WHEN a.status IN ('pooled','paid') THEN 'approved'
        WHEN pilot.expires_at>now() AND pilot.revoked_at IS NULL AND pilot.payout_id IS NULL THEN 'approved'
        ELSE 'requested' END AS "reviewStatus", a.payout_id AS "payoutId", a.created_at AS "createdAt"
    FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a ON w.allocation_id=a.id LEFT JOIN shared_payment.payout_pilots pilot ON pilot.request_id=w.approval_id
    WHERE a.environment=$1 AND a.project_id=$2 AND w.project_id=$2 AND a.id>$3 ORDER BY a.id LIMIT 101` : `
    SELECT resource_id AS "paymentId", gross::text, earnings::text, status,model,
      platform_fee::text AS "platformFee",payee_total::text AS "payeeTotal",project_commission::text AS "projectCommission",
      refunded::text,disputed::text,reserved::text, available_at AS "availableAt",
      created_at AS "createdAt", settled_at AS "settledAt", CASE WHEN settled_at IS NOT NULL THEN processing::text END AS processing
    FROM shared_payment.project_settlements WHERE environment=$1 AND project_id=$2 AND resource_id>$3
      AND ($4 OR model<>'legacy') ORDER BY resource_id LIMIT 101`,
    [...scope, parsed.data.cursor ?? '', ...(withdrawals ? [] : [path === '/payments/settlements'])]);
  const records = result.rows.slice(0,100).map(row => withdrawals ? row
    : { ...row, expectedDepositAt: row.settledAt ? null : expectedDepositAt(row.availableAt, payoutWeekdays) });
  return { records, ...(result.rows.length > 100 ? { nextCursor: records[99][withdrawals ? 'allocationId' : 'paymentId'] } : {}) };
}
