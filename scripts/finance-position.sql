\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'Asia/Manila';
COPY (
WITH activity AS (
  SELECT environment,project_id,merchant_account_id,'gross' AS kind, amount_minor AS amount
    FROM shared_payment.resource_owners
    WHERE resource_type='payment' AND status IN ('paid','refunded','partially_refunded') AND currency='PHP'
  UNION ALL
  SELECT environment,project_id,merchant_account_id,kind,delta
    FROM shared_payment.finance_entries WHERE effective_at<=now()
  UNION ALL
  SELECT environment,project_id,merchant_account_id,
         CASE WHEN status='paid' THEN 'sent' ELSE 'in_transit' END,-(net+fee)
    FROM shared_payment.payouts WHERE status<>'failed'
  UNION ALL
  SELECT environment,project_id,merchant_account_id,'committed',-amount
    FROM shared_payment.payout_allocations WHERE NOT template AND status IN ('held','released')
), balances AS (
  SELECT environment,project_id,merchant_account_id,
    coalesce(sum(amount) FILTER(WHERE kind='gross'),0) AS gross,
    coalesce(sum(amount) FILTER(WHERE kind='settlement'),0) AS settled,
    coalesce(-sum(amount) FILTER(WHERE kind IN ('processing_fee','commission')),0) AS fees,
    coalesce(-sum(amount) FILTER(WHERE kind IN ('dispute','refund','recovery')),0) AS losses,
    coalesce(-sum(amount) FILTER(WHERE kind IN ('reserve','release')),0) AS reserved,
    coalesce(-sum(amount) FILTER(WHERE kind='committed'),0) AS committed,
    coalesce(-sum(amount) FILTER(WHERE kind='in_transit'),0) AS in_transit,
    coalesce(-sum(amount) FILTER(WHERE kind IN ('sent','manual_payout')),0) AS disbursed,
    coalesce(sum(amount) FILTER(WHERE kind<>'gross'),0) AS balance
  FROM activity GROUP BY environment,project_id,merchant_account_id
)
SELECT now() AS as_of,environment,code,project_id,merchant_account_id,'PHP' AS currency,
  gross,gross-settled AS unreconciled,settled,fees,losses,reserved,committed,in_transit,disbursed,
  greatest(balance,0) AS uncommitted, greatest(-balance,0) AS deficit
FROM balances LEFT JOIN shared_payment.project_codes USING(project_id)
ORDER BY environment,code,merchant_account_id
) TO STDOUT WITH CSV HEADER;
COMMIT;
