import type { Pool } from 'pg';
import { z } from 'zod';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

const approval = z.strictObject({
  sponsored:z.literal(true).optional(),
  withdrawalId:z.string().uuid().optional(),
  projectWithdrawal:z.boolean().optional(),
  reject:z.literal(true).optional(),
  holdException: z.literal(true).optional(),
  payeeId: z.string().regex(/^pye_[A-Za-z0-9]+$/), gross: z.number().int().min(10000).max(5000000),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), last4: z.string().regex(/^\d{4}$/),
  requester: z.string().email(), actor: z.string().email(), hours: z.number().int().min(1).max(24),
  request: z.string().regex(/^frq_[a-z0-9]{24}$/),
});

export async function pilot(pool: Pool | undefined, ctx: PaymentContext, payee: unknown, body?: unknown) {
  if (!pool || ctx.environment !== 'live' || ctx.consumerServiceId !== 'console') {
    throw new PayMongoError('Live console required',403,'FORBIDDEN');
  }
  if (typeof payee === 'string') {
    const { rows } = await pool.query(`SELECT shared_payment.pilot_fingerprint(p) AS fingerprint,
      (SELECT s.testing_max FROM shared_payment.project_payout_settings s
        WHERE s.project_id=p.project_id AND s.environment='live' AND s.testing_until>clock_timestamp()
        AND p.destination_hold_until>clock_timestamp() AND p.verified_at>=p.destination_hold_until-interval '24 hours'
        AND NOT EXISTS(SELECT FROM shared_payment.payout_pilots a WHERE a.project_id=p.project_id
          AND a.testing_window=s.testing_until AND a.revoked_at IS NULL)) AS "testingMax",
      (SELECT r.request_id FROM shared_payment.payee_cashout_requests r WHERE r.payee_id=p.id
        AND r.project_id=p.project_id AND r.rejected_by IS NULL AND r.payout_id IS NULL
        AND r.weekly_period IS NOT NULL AND r.expires_at>now() LIMIT 1) AS "weeklyRequest",
      p.verified_by AS "verifiedBy", right(p.destination->>'accountNumber',4) AS last4 FROM shared_payment.payees p
      WHERE environment='live' AND project_id=$1 AND id=$2 AND status='active' AND verified_at<=now()
      AND destination IS NOT NULL`,[ctx.projectId,payee]);
    if (!rows[0]) throw new PayMongoError('Choose a verified payee with a destination',409,'PAYEE_NOT_VERIFIED');
    return rows[0];
  }
  const result = approval.safeParse(body);
  if (!result.success) throw new PayMongoError('Invalid pilot',400,'INVALID_PILOT');
  const a = result.data;
  try {
    if (a.withdrawalId && !a.holdException) {
      await pool.query('SELECT shared_payment.review_withdrawal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [ctx.projectId,a.request,a.payeeId,a.gross,a.fingerprint,a.requester,a.actor,a.hours,a.withdrawalId,!!a.projectWithdrawal,!a.reject]);
      return {enabled:!a.reject};
    }
    if(a.reject || a.withdrawalId || a.projectWithdrawal) throw new Error('Invalid review');
    const approve = a.holdException ? 'approve_hold_exception' : 'approve_pilot';
    await pool.query(`SELECT shared_payment.${approve}($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.projectId,a.request,a.payeeId,a.gross,a.fingerprint,a.requester,a.actor,a.hours]);
  } catch {
    throw new PayMongoError('Check the parent wallet, current approval and verified destination',409,'PILOT_UNAVAILABLE');
  }
  return { enabled:true };
}
