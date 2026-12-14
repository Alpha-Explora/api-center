import type { Pool } from 'pg';
import { z } from 'zod';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

const approval = z.strictObject({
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
      right(p.destination->>'accountNumber',4) AS last4 FROM shared_payment.payees p
      WHERE environment='live' AND project_id=$1 AND id=$2 AND status='active' AND verified_at<=now()
      AND destination IS NOT NULL`,[ctx.projectId,payee]);
    if (!rows[0]) throw new PayMongoError('Choose a verified payee with a destination',409,'PAYEE_NOT_VERIFIED');
    return rows[0];
  }
  const result = approval.safeParse(body);
  if (!result.success) throw new PayMongoError('Invalid pilot',400,'INVALID_PILOT');
  const a = result.data;
  try {
    await pool.query('SELECT shared_payment.approve_pilot($1,$2,$3,$4,$5,$6,$7,$8)',
      [ctx.projectId,a.request,a.payeeId,a.gross,a.fingerprint,a.requester,a.actor,a.hours]);
  } catch {
    throw new PayMongoError('Check the parent wallet, current approval and verified destination',409,'PILOT_UNAVAILABLE');
  }
  return { enabled:true };
}
