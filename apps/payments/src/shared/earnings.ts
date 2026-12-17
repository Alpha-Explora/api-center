import type { Pool } from 'pg';
import { z } from 'zod';
import { PayMongoError } from './payment-errors';
import type { PaymentContext } from './payment-owner-store';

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
      coalesce(p.status,CASE WHEN r.expires_at<=now() THEN 'expired' ELSE 'requested' END) AS status
      FROM shared_payment.payee_cashout_requests r LEFT JOIN shared_payment.payouts p
        ON p.id=r.payout_id AND p.project_id=r.project_id AND p.environment='live'
      WHERE r.project_id=$1 AND r.request_id::text>$2 ORDER BY r.request_id::text LIMIT 101`,[ctx.projectId,parsed.data.cursor??'']);
    return {records:result.rows.slice(0,100),...(result.rows.length>100?{nextCursor:result.rows[99].requestId}:{})};
  }
  const withdrawals = path === '/payments/earnings/withdrawals';
  const result = await pool.query(withdrawals ? `
    SELECT a.id AS "allocationId", w.request_id AS "requestId", a.payee_id AS "payeeId",
      a.amount::text, a.status, a.payout_id AS "payoutId", a.created_at AS "createdAt"
    FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a ON w.allocation_id=a.id
    WHERE a.environment=$1 AND a.project_id=$2 AND w.project_id=$2 AND a.id>$3 ORDER BY a.id LIMIT 101` : `
    SELECT resource_id AS "paymentId", gross::text, earnings::text, status,model,
      platform_fee::text AS "platformFee",payee_total::text AS "payeeTotal",project_commission::text AS "projectCommission",
      refunded::text,disputed::text,reserved::text, available_at AS "availableAt",
      created_at AS "createdAt", settled_at AS "settledAt", CASE WHEN settled_at IS NOT NULL THEN processing::text END AS processing
    FROM shared_payment.project_settlements WHERE environment=$1 AND project_id=$2 AND resource_id>$3
      AND ($4 OR model<>'legacy') ORDER BY resource_id LIMIT 101`,
    [...scope, parsed.data.cursor ?? '', ...(withdrawals ? [] : [path === '/payments/settlements'])]);
  const records = result.rows.slice(0,100);
  return { records, ...(result.rows.length > 100 ? { nextCursor: records[99][withdrawals ? 'allocationId' : 'paymentId'] } : {}) };
}
