BEGIN;
CREATE TABLE shared_payment.monthly_statements (
  environment text NOT NULL,
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  period date NOT NULL,
  totals jsonb NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(environment,project_id,period)
);
ALTER TABLE shared_payment.monthly_statements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.monthly_statements FROM PUBLIC,payments_runtime;
GRANT SELECT ON shared_payment.monthly_statements TO payments_runtime;
CREATE POLICY statements_read ON shared_payment.monthly_statements FOR SELECT TO payments_runtime USING(true);
CREATE FUNCTION shared_payment.refresh_statements() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  INSERT INTO shared_payment.monthly_statements(environment,project_id,period,totals)
  SELECT environment,project_id,period,jsonb_object_agg(kind,total::text)
  FROM (
    SELECT environment,project_id,date_trunc('month',effective_at AT TIME ZONE 'Asia/Manila')::date AS period,
      kind,sum(delta) AS total FROM shared_payment.finance_entries
    WHERE environment='live' AND merchant_account_id='parent'
      AND effective_at<date_trunc('month',now() AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila'
    GROUP BY 1,2,3,4
  ) entries GROUP BY 1,2,3
  ON CONFLICT(environment,project_id,period) DO UPDATE SET totals=excluded.totals,refreshed_at=now()
    WHERE shared_payment.monthly_statements.totals IS DISTINCT FROM excluded.totals;
$$;
REVOKE ALL ON FUNCTION shared_payment.refresh_statements() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.refresh_statements() TO payments_runtime;
COMMIT;
