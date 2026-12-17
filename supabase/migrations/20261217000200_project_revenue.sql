BEGIN;
ALTER TABLE shared_payment.payout_allocations ADD COLUMN revenue_price jsonb;

CREATE TABLE shared_payment.project_beneficiaries (
  id uuid PRIMARY KEY,
  environment text NOT NULL CHECK(environment IN ('test','live')),
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  payee_id text NOT NULL REFERENCES shared_payment.payees,
  fingerprint text NOT NULL,
  requested_by text NOT NULL,
  evidence text NOT NULL CHECK(length(trim(evidence)) BETWEEN 3 AND 400),
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved boolean,
  reviewed_by text CHECK(lower(trim(reviewed_by))<>lower(trim(requested_by))),
  reviewed_at timestamptz,
  retired_at timestamptz
);
CREATE UNIQUE INDEX project_beneficiary_active ON shared_payment.project_beneficiaries(environment,project_id)
  WHERE approved AND retired_at IS NULL;
CREATE UNIQUE INDEX project_beneficiary_pending ON shared_payment.project_beneficiaries(environment,project_id)
  WHERE approved IS NULL;
ALTER TABLE shared_payment.project_beneficiaries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.project_beneficiaries FROM PUBLIC,anon,authenticated,payments_runtime;
GRANT SELECT ON shared_payment.project_beneficiaries TO payments_runtime;
CREATE POLICY read_beneficiaries ON shared_payment.project_beneficiaries FOR SELECT TO payments_runtime USING(true);

CREATE FUNCTION shared_payment.review_beneficiary(env text, project text, actor text, request uuid,
  recipient text, reason text, decision boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  p shared_payment.payees%ROWTYPE;
  b shared_payment.project_beneficiaries%ROWTYPE;
BEGIN
  IF actor IS NULL OR length(trim(actor))<3 THEN RAISE EXCEPTION 'Named actor required'; END IF;
  IF decision IS NOT NULL THEN
    SELECT * INTO STRICT b FROM shared_payment.project_beneficiaries
      WHERE id=request AND environment=env AND project_id=project AND approved IS NULL FOR UPDATE;
    recipient:=b.payee_id;
    IF NOT decision THEN
      UPDATE shared_payment.project_beneficiaries SET approved=false,reviewed_by=actor,reviewed_at=clock_timestamp() WHERE id=request;
      RETURN;
    END IF;
  END IF;
  SELECT * INTO STRICT p FROM shared_payment.payees WHERE environment=env AND project_id=project AND id=recipient
    AND status='active' AND verified_at<=now() AND destination IS NOT NULL FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF EXISTS(SELECT FROM shared_payment.payout_allocations WHERE environment=env AND project_id=project AND payee_id=recipient
    AND resource_type<>'earnings' AND status<>'cancelled') THEN RAISE EXCEPTION 'Dedicated beneficiary required'; END IF;
  IF decision IS NULL THEN
    INSERT INTO shared_payment.project_beneficiaries(id,environment,project_id,payee_id,fingerprint,requested_by,evidence)
      VALUES(request,env,project,recipient,shared_payment.pilot_fingerprint(p),actor,reason);
    RETURN;
  END IF;
  IF b.fingerprint<>shared_payment.pilot_fingerprint(p) OR EXISTS(SELECT FROM shared_payment.payout_allocations
    WHERE environment=env AND project_id=project AND resource_type='earnings' AND status NOT IN ('paid','cancelled'))
    THEN RAISE EXCEPTION 'Changed recipient or open withdrawals'; END IF;
  UPDATE shared_payment.project_beneficiaries SET retired_at=clock_timestamp()
    WHERE environment=env AND project_id=project AND approved AND retired_at IS NULL;
  UPDATE shared_payment.project_beneficiaries SET approved=true,reviewed_by=actor,reviewed_at=clock_timestamp() WHERE id=request;
END $$;
REVOKE ALL ON FUNCTION shared_payment.review_beneficiary(text,text,text,uuid,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.review_beneficiary(text,text,text,uuid,text,text,boolean) TO payments_runtime;

CREATE FUNCTION shared_payment.protect_project_recipient() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM shared_payment.payees WHERE id=NEW.payee_id AND environment=NEW.environment AND project_id=NEW.project_id FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT FROM shared_payment.project_beneficiaries WHERE environment=NEW.environment
    AND project_id=NEW.project_id AND payee_id=NEW.payee_id AND approved AND retired_at IS NULL)
    THEN RAISE EXCEPTION 'Shop allocation requires a project merchant'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_project_recipient BEFORE INSERT OR UPDATE OF payee_id ON shared_payment.payout_allocations
  FOR EACH ROW WHEN (NEW.resource_type<>'earnings') EXECUTE FUNCTION shared_payment.protect_project_recipient();

CREATE FUNCTION shared_payment.attach_revenue_price() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM shared_payment.finance_requests f WHERE f.environment=NEW.environment AND f.project_id=NEW.project_id
    AND f.id::text=NEW.revenue_price->>'id' AND f.kind='policy' AND f.approved AND f.rules ? 'revenue')
    OR EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment=NEW.environment AND e.project_id=NEW.project_id
      AND e.resource_id=NEW.payment_id AND kind='settlement') THEN RAISE EXCEPTION 'Invalid or settled allocation'; END IF;
  UPDATE shared_payment.payment_prices SET policy=NEW.revenue_price-'share'
    WHERE environment=NEW.environment AND project_id=NEW.project_id AND resource_id=NEW.payment_id;
  RETURN NEW;
END $$;
CREATE TRIGGER attach_revenue_price AFTER INSERT OR UPDATE OF payment_id ON shared_payment.payout_allocations
  FOR EACH ROW WHEN (NEW.payment_id IS NOT NULL AND NEW.revenue_price IS NOT NULL)
  EXECUTE FUNCTION shared_payment.attach_revenue_price();
CREATE OR REPLACE FUNCTION shared_payment.capture_price() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO shared_payment.payment_prices VALUES(NEW.environment,NEW.project_id,NEW.resource_id,
    coalesce((SELECT a.revenue_price-'share' FROM shared_payment.payout_allocations a WHERE a.environment=NEW.environment
      AND a.project_id=NEW.project_id AND a.payment_id=NEW.resource_id AND a.revenue_price IS NOT NULL LIMIT 1),
      shared_payment.pricing_at(NEW.environment,NEW.project_id,NEW.created_at),'{}'));
  RETURN NEW;
END $$;

CREATE OR REPLACE VIEW shared_payment.project_settlements WITH (security_invoker=true) AS
SELECT p.environment,p.project_id,p.resource_id,p.created_at,p.amount_minor AS gross,
  CASE WHEN m.policy_id IS NOT NULL THEN shared_payment.price_charge(p.amount_minor,s.policy)
    WHEN s.policy#>>'{rules,revenue,model}' IS NULL THEN 0
    WHEN s.policy#>>'{rules,revenue,model}'<>'direct' AND s.policy->>'grossCommission' IS NULL THEN 0
    WHEN j.settled_at IS NULL THEN coalesce((s.policy->>'estimatedNet')::bigint,
      greatest(0,p.amount_minor-shared_payment.price_charge(p.amount_minor,s.policy)))
    WHEN j.refunded>0 AND s.policy#>>'{rules,revenue,refund}'='full' THEN 0
    ELSE greatest(0,round((p.amount_minor-j.processing-j.platform-a.total)*
      CASE WHEN s.policy#>>'{rules,revenue,refund}'='proportional'
        THEN greatest(0,p.amount_minor-j.refunded)/nullif(p.amount_minor::numeric,0) ELSE 1 END))::bigint END AS earnings,
  x.available_at,j.settled_at,j.processing,
  CASE WHEN j.settled_at IS NOT NULL THEN 'settled'
    WHEN EXISTS(SELECT FROM shared_payment.finance_requests f WHERE f.environment=p.environment
      AND f.project_id=p.project_id AND f.resource_id=p.resource_id AND f.kind='settlement' AND f.approved IS NOT TRUE)
      THEN 'review' ELSE 'pending' END AS status,
  j.platform AS platform_fee,a.total AS payee_total,j.refunded,j.disputed,j.reserved,
  coalesce((s.policy->>'grossCommission')::bigint,CASE WHEN m.policy_id IS NOT NULL
    THEN shared_payment.price_charge(p.amount_minor,s.policy) ELSE 0 END) AS project_commission,
  coalesce(s.policy#>>'{rules,revenue,model}',CASE WHEN m.policy_id IS NOT NULL THEN 'marketplace' ELSE 'legacy' END) AS model
FROM shared_payment.resource_owners p
LEFT JOIN shared_payment.payment_prices s USING(environment,project_id,resource_id)
LEFT JOIN shared_payment.marketplace_policies m ON m.policy_id::text=s.policy->>'id'
LEFT JOIN shared_payment.settlement_expectations x ON p.environment='live' AND x.project_id=p.project_id AND x.resource_id=p.resource_id
LEFT JOIN LATERAL (
  SELECT max(e.effective_at) FILTER(WHERE kind='settlement') AS settled_at,
    coalesce(sum(e.amount) FILTER(WHERE kind='processing_fee'),0) AS processing,
    coalesce(sum(e.amount) FILTER(WHERE kind='commission'),0) AS platform,
    coalesce(sum(e.amount) FILTER(WHERE kind='refund'),0) AS refunded,
    coalesce(-sum(e.delta) FILTER(WHERE kind IN ('dispute','recovery')),0) AS disputed,
    coalesce(-sum(e.delta) FILTER(WHERE kind IN ('reserve','release')),0) AS reserved
  FROM shared_payment.finance_entries e WHERE e.environment=p.environment AND e.project_id=p.project_id
    AND e.resource_id=p.resource_id AND e.merchant_account_id='parent'
) j ON true
LEFT JOIN LATERAL (
  SELECT coalesce(sum(amount),0) AS total FROM shared_payment.payout_allocations l
  WHERE l.project_id=p.project_id AND l.environment=p.environment AND l.payment_id=p.resource_id
    AND l.merchant_account_id='parent' AND NOT l.template AND l.resource_type<>'earnings'
) a ON true
WHERE p.resource_type='payment' AND p.status IN ('paid','refunded','partially_refunded')
  AND p.currency='PHP' AND p.merchant_account_id='parent';
GRANT SELECT ON shared_payment.project_settlements TO payments_runtime;

CREATE OR REPLACE FUNCTION shared_payment.earnings_balance(env text, project text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH income AS (
    SELECT coalesce(sum(earnings) FILTER(WHERE settled_at IS NULL),0) pending,
      coalesce(sum(earnings) FILTER(WHERE settled_at IS NOT NULL),0) earned,
      min(available_at) FILTER(WHERE settled_at IS NULL) upcoming
    FROM shared_payment.project_settlements WHERE environment=env AND project_id=project
  ), allocations AS (
    SELECT coalesce(sum(amount) FILTER(WHERE resource_type='earnings' AND status='paid'),0) withdrawn,
      coalesce(sum(amount) FILTER(WHERE resource_type='earnings' AND status IN ('held','released','pooled')),0) reserved,
      coalesce(sum(amount) FILTER(WHERE status IN ('held','released')),0) committed
    FROM shared_payment.payout_allocations WHERE environment=env AND project_id=project AND merchant_account_id='parent' AND NOT template
  ), funds AS (
    SELECT coalesce((SELECT sum(delta) FROM shared_payment.finance_entries WHERE environment=env AND project_id=project
      AND merchant_account_id='parent' AND effective_at<=now()),0)
    -coalesce((SELECT sum(net+fee) FROM shared_payment.payouts WHERE environment=env AND project_id=project
      AND merchant_account_id='parent' AND status<>'failed'),0) net
  )
  SELECT jsonb_build_object('currency','PHP','pending',pending::text,'earned',earned::text,'reserved',reserved::text,
    'withdrawn',withdrawn::text,'nextAvailability',upcoming,
    'available',greatest(0,least(earned-withdrawn-reserved,net-committed))::text,
    'beneficiary',(SELECT jsonb_build_object('payeeId',b.payee_id,'valid',p.status='active' AND p.verified_at<=now()
      AND p.destination IS NOT NULL AND b.fingerprint=shared_payment.pilot_fingerprint(p))
      FROM shared_payment.project_beneficiaries b JOIN shared_payment.payees p ON p.id=b.payee_id
        AND p.environment=b.environment AND p.project_id=b.project_id
      WHERE b.environment=env AND b.project_id=project AND b.approved AND b.retired_at IS NULL),
    'model',coalesce(shared_payment.pricing_at(env,project,now())#>>'{rules,revenue,model}',
      CASE WHEN EXISTS(SELECT FROM shared_payment.marketplace_policies WHERE policy_id::text=shared_payment.pricing_at(env,project,now())->>'id')
        THEN 'marketplace' ELSE 'legacy' END),
    'marketplace',coalesce(shared_payment.pricing_at(env,project,now())#>>'{rules,revenue,model}'='marketplace',false) OR EXISTS(SELECT FROM shared_payment.marketplace_policies
      WHERE policy_id::text=shared_payment.pricing_at(env,project,now())->>'id'))
  FROM income,allocations,funds
$$;
REVOKE ALL ON FUNCTION shared_payment.earnings_balance(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.earnings_balance(text,text) TO payments_runtime;

CREATE OR REPLACE FUNCTION shared_payment.request_earnings(project text,org text,service text,payee text,principal bigint,request uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  target shared_payment.payees%ROWTYPE;
  existing shared_payment.payout_allocations%ROWTYPE;
  allocation text := 'pal_'||replace(gen_random_uuid()::text,'-','');
BEGIN
  SELECT * INTO STRICT target FROM shared_payment.payees WHERE project_id=project AND environment='live'
    AND organization_id=org AND id=payee AND status='active' AND verified_at<=now()
    AND destination IS NOT NULL AND coalesce(destination_hold_until,now())<=now() FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  SELECT a.* INTO existing FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a
    ON a.id=w.allocation_id WHERE w.project_id=project AND w.request_id=request;
  IF FOUND THEN
    IF existing.payee_id<>payee OR existing.amount<>principal OR existing.consumer_service_id<>service
      THEN RAISE EXCEPTION 'Withdrawal request conflict'; END IF;
    RETURN existing.id;
  END IF;
  IF NOT EXISTS(SELECT FROM shared_payment.project_beneficiaries b WHERE environment='live' AND project_id=project
      AND payee_id=payee AND approved AND retired_at IS NULL AND b.fingerprint=shared_payment.pilot_fingerprint(target))
    THEN RAISE EXCEPTION 'Approved project beneficiary required'; END IF;
  IF NOT EXISTS(SELECT FROM shared_payment.project_payout_settings cfg WHERE cfg.environment='live' AND cfg.project_id=project
    AND principal BETWEEN cfg.on_demand_minimum AND cfg.on_demand_daily_cap
    AND principal-CASE WHEN cfg.cash_out_fee_bearer='payee' THEN cfg.transfer_fee ELSE 0 END>=cfg.minimum_payout
    AND principal+CASE WHEN cfg.cash_out_fee_bearer='platform' THEN cfg.transfer_fee ELSE 0 END
      <=(shared_payment.earnings_balance('live',project)->>'available')::bigint)
    THEN RAISE EXCEPTION 'Withdrawal outside cash-out limits'; END IF;
  IF principal NOT BETWEEN 10000 AND 5000000
    OR EXISTS(SELECT FROM shared_payment.payout_allocations WHERE environment='live' AND payee_id=payee
      AND status NOT IN ('cancelled','paid'))
    THEN RAISE EXCEPTION 'Earnings unavailable or payee has open allocations'; END IF;
  INSERT INTO shared_payment.payout_allocations(id,environment,organization_id,project_id,consumer_service_id,merchant_account_id,
    payee_id,resource_type,resource_id,reference_id,amount,gross_amount,status,held_at)
    VALUES(allocation,'live',org,project,service,'parent',payee,'earnings',allocation,request::text,principal,principal,'released',now());
  INSERT INTO shared_payment.earnings_withdrawals VALUES(project,request,allocation,shared_payment.pilot_fingerprint(target));
  RETURN allocation;
END $$;
REVOKE ALL ON FUNCTION shared_payment.request_earnings(text,text,text,text,bigint,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.request_earnings(text,text,text,text,bigint,uuid) TO payments_runtime;
CREATE OR REPLACE FUNCTION shared_payment.reconcile_marketplace(project text, request uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF NOT EXISTS (
    SELECT FROM shared_payment.finance_requests f JOIN shared_payment.resource_owners p
      USING(environment,project_id,resource_id,merchant_account_id)
    JOIN shared_payment.payment_prices s USING(environment,project_id,resource_id)
    LEFT JOIN shared_payment.marketplace_policies m ON s.policy->>'id'=m.policy_id::text
    WHERE (m.auto_reconcile OR (s.policy#>>'{rules,revenue,autoReconcile}'='true'
      AND (s.policy#>>'{rules,revenue,model}'='direct' OR s.policy ? 'grossCommission')))
      AND f.id=request AND f.environment='live' AND f.project_id=project AND f.requested_by='paymongo-import'
      AND f.kind='settlement' AND f.approved IS NULL AND f.amount=p.amount_minor AND f.fee>=0
      AND p.resource_type='payment' AND p.status='paid' AND p.currency='PHP' AND p.merchant_account_id='parent'
      AND NOT EXISTS(SELECT FROM shared_payment.dispute_inbox d WHERE d.environment='live' AND d.provider_payment_id=p.provider_resource_id)
      AND NOT EXISTS(SELECT FROM shared_payment.finance_requests other WHERE other.environment='live'
        AND other.project_id=project AND other.resource_id=f.resource_id AND other.id<>f.id)
      AND NOT EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment='live'
        AND e.project_id=project AND e.resource_id=f.resource_id)
      AND f.amount-f.fee-shared_payment.price_charge(f.amount,s.policy)>=coalesce((
        SELECT sum(amount) FROM shared_payment.payout_allocations a WHERE a.environment='live' AND a.project_id=project
          AND a.payment_id=p.resource_id AND NOT a.template AND a.status<>'cancelled'),0)
  ) THEN RETURN false; END IF;
  PERFORM shared_payment.finance_decide('live',project,'paymongo-deposit-verifier',request,true);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION shared_payment.reconcile_marketplace(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.reconcile_marketplace(text,uuid) TO payments_runtime;


CREATE FUNCTION shared_payment.propose_project_commission(env text, project text, actor text, item jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  current_price jsonb;
  prior shared_payment.finance_requests%ROWTYPE;
  terms jsonb;
BEGIN
  current_price:=shared_payment.pricing_at(env,project,clock_timestamp());
  SELECT * INTO STRICT prior FROM shared_payment.finance_requests WHERE id::text=current_price->>'id' AND project_id=project
    AND environment=env AND kind='policy' AND approved AND rules#>>'{revenue,model}'='marketplace';
  terms:=jsonb_set(jsonb_set(prior.rules,'{revenue,commission}',item->'commission'),'{revenue,overrides}',item->'overrides')
    ||jsonb_build_object('priorPolicy',prior.id);
  RETURN shared_payment.finance_propose(env,project,actor,jsonb_build_object('kind','policy','source',item->>'source',
    'bps',prior.bps,'fixed',prior.fixed,'rules',terms,'evidence',item->>'evidence'));
END $$;
REVOKE ALL ON FUNCTION shared_payment.propose_project_commission(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.propose_project_commission(text,text,text,jsonb) TO payments_runtime;

CREATE FUNCTION shared_payment.validate_revenue_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.rules ? 'priorPolicy' AND (shared_payment.pricing_at(NEW.environment,NEW.project_id,clock_timestamp())->>'id')
    IS DISTINCT FROM NEW.rules->>'priorPolicy' THEN RAISE EXCEPTION 'Superseded fee terms'; END IF;
  IF NEW.rules->>'scope' IS DISTINCT FROM 'project' OR EXISTS(
    SELECT FROM jsonb_object_keys(NEW.rules#>'{revenue,overrides}') AS x(key)
    WHERE NOT EXISTS(SELECT FROM shared_payment.payees p WHERE p.id=x.key AND p.environment=NEW.environment
      AND p.project_id=NEW.project_id AND p.status='active')) THEN RAISE EXCEPTION 'Invalid project overrides'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_revenue_policy BEFORE UPDATE OF approved ON shared_payment.finance_requests
  FOR EACH ROW WHEN (NEW.kind='policy' AND NEW.approved AND NEW.rules ? 'revenue')
  EXECUTE FUNCTION shared_payment.validate_revenue_policy();
CREATE FUNCTION shared_payment.share_settled(env text,project text,payment text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT env<>'live' OR payment IS NULL OR NOT EXISTS (
    SELECT FROM shared_payment.payment_prices s LEFT JOIN shared_payment.marketplace_policies m ON m.policy_id::text=s.policy->>'id'
    WHERE s.environment=env AND s.project_id=project AND s.resource_id=payment
      AND (m.policy_id IS NOT NULL OR s.policy#>'{rules,revenue}' IS NOT NULL)
      AND NOT EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment=env AND e.project_id=project
        AND e.resource_id=payment AND e.merchant_account_id='parent' AND e.kind='settlement' AND e.effective_at<=now()))
$$;
REVOKE ALL ON FUNCTION shared_payment.share_settled(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.share_settled(text,text,text) TO payments_runtime;

CREATE FUNCTION shared_payment.prepare_project_withdrawals() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  row_data record;
  terms jsonb;
  available bigint;
  prepared integer:=0;
  today date:=(now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  FOR row_data IN SELECT b.project_id,b.payee_id,p.organization_id,s.on_demand_daily_cap,s.transfer_fee,s.cash_out_fee_bearer
    FROM shared_payment.project_beneficiaries b JOIN shared_payment.payees p ON p.id=b.payee_id
    JOIN shared_payment.project_payout_settings s ON s.project_id=b.project_id AND s.environment=b.environment
    WHERE b.environment='live' AND b.approved AND b.retired_at IS NULL AND s.on_demand_minimum IS NOT NULL
      AND p.status='active' AND shared_payment.pilot_fingerprint(p)=b.fingerprint
    ORDER BY b.project_id
  LOOP
    terms:=shared_payment.pricing_at('live',row_data.project_id,clock_timestamp())#>'{rules,revenue,withdrawal}';
    IF terms IS NULL OR terms->>'mode' NOT IN ('automatic','weekly')
      OR (terms->>'mode'='weekly' AND extract(isodow FROM today)<>(terms->>'weekday')::int)
      OR EXISTS(SELECT FROM shared_payment.payout_allocations a WHERE a.environment='live' AND a.project_id=row_data.project_id
        AND a.resource_type='earnings' AND (a.status NOT IN ('paid','cancelled') OR (a.created_at AT TIME ZONE 'Asia/Manila')::date=today))
      THEN CONTINUE; END IF;
    available:=least(5000000,row_data.on_demand_daily_cap,
      (shared_payment.earnings_balance('live',row_data.project_id)->>'available')::bigint
       -CASE WHEN row_data.cash_out_fee_bearer='platform' THEN row_data.transfer_fee ELSE 0 END);
    IF available>=(terms->>'threshold')::bigint THEN
      BEGIN
        PERFORM shared_payment.request_earnings(row_data.project_id,row_data.organization_id,'finance-schedule',
          row_data.payee_id,available,gen_random_uuid());
        prepared:=prepared+1;
      EXCEPTION WHEN raise_exception OR no_data_found THEN CONTINUE;
      END;
    END IF;
  END LOOP;
  RETURN prepared;
END $$;
REVOKE ALL ON FUNCTION shared_payment.prepare_project_withdrawals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.prepare_project_withdrawals() TO payments_runtime;
CREATE TABLE shared_payment.payee_cashout_requests (
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  request_id uuid NOT NULL,
  payee_id text NOT NULL REFERENCES shared_payment.payees,
  service_id text NOT NULL,
  gross bigint NOT NULL CHECK(gross BETWEEN 10000 AND 5000000),
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  payout_id text UNIQUE REFERENCES shared_payment.payouts,
  PRIMARY KEY(project_id,request_id)
);
ALTER TABLE shared_payment.payee_cashout_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.payee_cashout_requests FROM PUBLIC,anon,authenticated,payments_runtime;
GRANT SELECT ON shared_payment.payee_cashout_requests TO payments_runtime;
CREATE POLICY read_cashouts ON shared_payment.payee_cashout_requests FOR SELECT TO payments_runtime USING(true);

CREATE FUNCTION shared_payment.request_payee_cashout(project text,org text,service text,payee text,principal bigint,request uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  p shared_payment.payees%ROWTYPE;
  cfg shared_payment.project_payout_settings%ROWTYPE;
  prior shared_payment.payee_cashout_requests%ROWTYPE;
  total bigint:=0;
  part bigint;
BEGIN
  SELECT * INTO STRICT p FROM shared_payment.payees WHERE id=payee AND project_id=project AND environment='live'
    AND organization_id=org AND status='active' AND verified_at<=now() AND destination IS NOT NULL
    AND coalesce(destination_hold_until,now())<=now() FOR UPDATE;
  SELECT * INTO prior FROM shared_payment.payee_cashout_requests WHERE project_id=project AND request_id=request;
  IF FOUND THEN
    IF prior.service_id<>service OR prior.payee_id<>payee OR prior.gross<>principal THEN RAISE EXCEPTION 'Conflicting request'; END IF;
    RETURN request;
  END IF;
  SELECT * INTO STRICT cfg FROM shared_payment.project_payout_settings WHERE project_id=project AND environment='live'
    AND principal BETWEEN on_demand_minimum AND on_demand_daily_cap
    AND principal-CASE WHEN cash_out_fee_bearer='payee' THEN transfer_fee ELSE 0 END>=minimum_payout;
  IF EXISTS(SELECT FROM shared_payment.payee_cashout_requests WHERE payee_id=payee AND payout_id IS NULL AND expires_at>now())
    OR EXISTS(SELECT FROM shared_payment.project_beneficiaries WHERE payee_id=payee AND approved AND retired_at IS NULL)
    OR EXISTS(SELECT FROM shared_payment.payee_adjustments WHERE payee_id=payee AND payout_id IS NULL AND voided_at IS NULL)
    THEN RAISE EXCEPTION 'Ineligible payee or outstanding request'; END IF;
  FOR part IN SELECT a.amount FROM shared_payment.payout_allocations a
    WHERE a.environment='live' AND a.project_id=project AND a.merchant_account_id='parent' AND a.payee_id=payee
      AND a.resource_type<>'earnings' AND a.status='released' AND NOT a.template
      AND coalesce(a.held_at,a.created_at)<=now()-cfg.settlement_hold_days*interval '24 hours'
      AND EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment='live' AND e.project_id=project
        AND e.resource_id=a.payment_id AND e.merchant_account_id='parent' AND e.kind='settlement' AND e.effective_at<=now())
    ORDER BY a.created_at,a.id FOR UPDATE
  LOOP
    IF part+total<=principal THEN total:=total+part; END IF;
  END LOOP;
  IF total<>principal THEN RAISE EXCEPTION 'Whole settled allocations required'; END IF;
  INSERT INTO shared_payment.payee_cashout_requests(project_id,request_id,payee_id,service_id,gross,fingerprint)
    VALUES(project,request,payee,service,principal,shared_payment.pilot_fingerprint(p));
  RETURN request;
END $$;
REVOKE ALL ON FUNCTION shared_payment.request_payee_cashout(text,text,text,text,bigint,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.request_payee_cashout(text,text,text,text,bigint,uuid) TO payments_runtime;

CREATE FUNCTION shared_payment.match_payee_cashout() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE shared_payment.payee_cashout_requests r SET payout_id=NEW.id FROM shared_payment.payees p
    WHERE r.project_id=NEW.project_id AND r.payee_id=NEW.payee_id AND r.gross=NEW.gross AND r.payout_id IS NULL
      AND r.expires_at>now() AND p.id=r.payee_id AND shared_payment.pilot_fingerprint(p)=r.fingerprint;
  RETURN NEW;
END $$;
CREATE TRIGGER match_payee_cashout AFTER INSERT ON shared_payment.payouts
  FOR EACH ROW WHEN (NEW.environment='live' AND NEW.trigger='cash_out') EXECUTE FUNCTION shared_payment.match_payee_cashout();
CREATE FUNCTION shared_payment.check_earnings_coverage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE balance jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  balance:=shared_payment.earnings_balance('live',NEW.project_id);
  IF (balance->>'earned')::numeric < (balance->>'withdrawn')::numeric + (balance->>'reserved')::numeric
    OR NOT EXISTS(SELECT FROM shared_payment.project_beneficiaries b JOIN shared_payment.payees p ON p.id=b.payee_id
      WHERE b.environment='live' AND b.project_id=NEW.project_id AND b.payee_id=NEW.payee_id AND b.approved
        AND b.retired_at IS NULL AND shared_payment.pilot_fingerprint(p)=b.fingerprint)
    THEN RAISE EXCEPTION 'Earnings no longer covered or beneficiary changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_earnings_coverage BEFORE UPDATE OF status ON shared_payment.payout_allocations
  FOR EACH ROW WHEN (NEW.resource_type='earnings' AND NEW.status='pooled')
  EXECUTE FUNCTION shared_payment.check_earnings_coverage();
COMMIT;
