\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE batch (
  environment text, merchant_account_id text, provider_payment_id text, source_id text,
  kind text, amount bigint, currency text, effective_at timestamptz, evidence text
) ON COMMIT DROP;
\copy batch FROM pstdin WITH (FORMAT csv, HEADER MATCH)
INSERT INTO shared_payment.finance_imports
  (environment,merchant_account_id,provider_payment_id,source_id,kind,amount,currency,effective_at,evidence)
SELECT * FROM batch
ON CONFLICT (environment,merchant_account_id,source_id,kind) DO NOTHING;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM batch b JOIN shared_payment.finance_imports i USING(environment,merchant_account_id,source_id,kind)
    WHERE (i.provider_payment_id,i.amount,i.currency,i.effective_at)
      IS DISTINCT FROM (b.provider_payment_id,b.amount,b.currency,b.effective_at)
  ) THEN RAISE EXCEPTION 'Conflicting source data. No rows imported.'; END IF;
END $$;
COMMIT;
