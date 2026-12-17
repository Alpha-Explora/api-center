import type { Pool } from 'pg';
import { z } from 'zod';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

const report=z.strictObject({month:z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),paymentId:z.string().max(200).optional()});
export async function projectReport(pool:Pool|undefined,ctx:PaymentContext,input:unknown){
  if(!pool) throw new PayMongoError('Database required',503,'STORAGE_REQUIRED');
  const parsed=report.safeParse(input);
  if(!parsed.success) throw new PayMongoError('Expected YYYY-MM',400,'INVALID_PERIOD');
  const {month,paymentId}=parsed.data;
  const result=await pool.query(`WITH bounds AS (SELECT ($3||'-01')::timestamp AS start_at),
    entries AS (SELECT resource_id AS "paymentId",kind,delta::text,effective_at AS "effectiveAt"
      FROM shared_payment.finance_entries,bounds WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent'
        AND ($4::text IS NULL OR resource_id=$4)
        AND effective_at>=start_at AT TIME ZONE 'Asia/Manila'
        AND effective_at<(start_at+interval '1 month') AT TIME ZONE 'Asia/Manila'
      ORDER BY effective_at,resource_id,kind,source_id LIMIT 10001)
    SELECT (coalesce((SELECT sum(delta) FROM shared_payment.finance_entries WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent'),0)
      -coalesce((SELECT sum(net+fee-sponsored_fee) FROM shared_payment.payouts WHERE environment=$1 AND project_id=$2 AND merchant_account_id='parent' AND status<>'failed'),0)
      -coalesce((SELECT sum(amount) FROM shared_payment.payout_allocations WHERE environment=$1 AND project_id=$2
        AND merchant_account_id='parent' AND NOT template AND status IN ('held','released')),0))::text AS balance,
      (SELECT coalesce(json_agg(entries),'[]') FROM entries) AS entries`,[ctx.environment,ctx.projectId,month,paymentId]);
  if(result.rows[0].entries.length>10000) throw new PayMongoError('Filter by payment',413,'EXPORT_TOO_LARGE');
  return {month,currency:'PHP',...result.rows[0]};
}
