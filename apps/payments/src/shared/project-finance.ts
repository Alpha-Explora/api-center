import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PaymentContext } from './payment-owner-store';
import { PayMongoError } from './payment-errors';

export function operationLabel(code: string, context: PaymentContext, key: string) {
  const digest = createHash('sha256').update(JSON.stringify([context.environment, context.projectId,
    context.consumerServiceId, 'checkout', key])).digest('hex').slice(0, 16).toUpperCase();
  return `${code}-${digest}`;
}

export async function checkoutLabel(pool: Pool | undefined, context: PaymentContext, key: string) {
  if (!pool) return undefined;
  const result = await pool.query('SELECT code FROM shared_payment.project_codes WHERE project_id=$1', [context.projectId]);
  return result.rows.length ? operationLabel(result.rows[0].code, context, key) : undefined;
}

export async function financeStatement(pool: Pool | undefined, context: PaymentContext, month: unknown, operator: boolean) {
  if (!pool) throw new PayMongoError('Persistent payment storage required', 503, 'STORAGE_REQUIRED');
  if (typeof month !== 'string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) {
    throw new PayMongoError('Expected YYYY-MM', 400, 'INVALID_PERIOD');
  }
  const result = await pool.query(`
    WITH bounds AS (SELECT ($4||'-01')::timestamp AS start_at),
    records AS (
      SELECT r.resource_type AS type,r.resource_id AS id,r.reference_id AS reference,
        r.amount_minor::text AS amount,r.currency,r.status,r.created_at AS created,
        r.snapshot->>'paymentId' AS related,
        CASE WHEN $5 THEN r.provider_resource_id END AS provider,
        CASE WHEN $5 THEN r.merchant_account_id END AS merchant
      FROM shared_payment.resource_owners r,bounds
      WHERE r.project_id=$1 AND r.environment=$2 AND r.tribe_id=$3
        AND r.resource_type IN ('payment','refund')
        AND r.created_at >= start_at AT TIME ZONE 'Asia/Manila'
        AND r.created_at < (start_at + interval '1 month') AT TIME ZONE 'Asia/Manila'
      ORDER BY r.created_at,r.resource_type,r.resource_id LIMIT 10001
    ), journal AS (
      SELECT kind,sum(delta)::text AS amount FROM shared_payment.finance_entries,bounds
      WHERE project_id=$1 AND environment=$2
        AND effective_at >= start_at AT TIME ZONE 'Asia/Manila'
        AND effective_at < (start_at + interval '1 month') AT TIME ZONE 'Asia/Manila'
      GROUP BY kind
    )
    SELECT code,now() AS "asOf",
      COALESCE((SELECT json_agg(records) FROM records),'[]') AS records,
      COALESCE((SELECT json_agg(journal) FROM journal),'[]') AS journal
    FROM shared_payment.project_codes WHERE project_id=$1`,
    [context.projectId,context.environment,context.tribeId,month,operator]);
  const row = result.rows[0];
  if (!row) throw new PayMongoError('Project code missing',409,'PROJECT_CODE_MISSING');
  if (row.records.length > 10000) throw new PayMongoError('Monthly export exceeds 10000 records',413,'EXPORT_TOO_LARGE');
  return { ...row, month, projectId: context.projectId, environment: context.environment };
}

export async function funded(client: PoolClient, project: string, merchant: string, spend: number, walletBudget: number, subsidy = 0) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('finance:'||$1,0))", [merchant]);
  const result = await client.query(`
    WITH balances AS (
      SELECT project_id,delta FROM shared_payment.finance_entries
        WHERE environment='live' AND merchant_account_id=$1 AND effective_at<=now()
      UNION ALL
      SELECT project_id,-(net+fee-sponsored_fee) FROM shared_payment.payouts
        WHERE environment='live' AND merchant_account_id=$1 AND status<>'failed'
    )
    SELECT EXISTS(SELECT FROM shared_payment.finance_controls
      WHERE environment='live' AND merchant_account_id=$1 AND project_id=$2 AND approved_until>now())
      AND COALESCE(sum(delta) FILTER(WHERE project_id=$2),0)>=($3::bigint-$5::bigint)
      AND COALESCE(sum(delta),0)>=($3::bigint-$5::bigint)
      AND (SELECT COALESCE(sum(net+fee),0) FROM shared_payment.payouts
        WHERE environment='live' AND merchant_account_id=$1 AND status NOT IN ('failed','paid')) + $3 <= $4
      AND ($5::bigint=0 OR $4::bigint >=
        (SELECT coalesce(sum(greatest(0,total)),0) FROM (SELECT sum(delta) total FROM balances GROUP BY project_id) projects)
        + (SELECT coalesce(sum(net+fee),0) FROM shared_payment.payouts WHERE environment='live'
          AND merchant_account_id=$1 AND status NOT IN ('failed','paid')) + $5::bigint)
      AS allowed FROM balances`,[merchant,project,spend,walletBudget,subsidy]);
  return result.rows[0].allowed === true;
}
