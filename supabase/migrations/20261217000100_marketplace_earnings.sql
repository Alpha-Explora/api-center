BEGIN;
CREATE TABLE shared_payment.marketplace_policies (
  policy_id uuid PRIMARY KEY REFERENCES shared_payment.finance_requests(id),
  evidence text NOT NULL CHECK (length(trim(evidence)) BETWEEN 8 AND 500),
  registered_by text NOT NULL DEFAULT session_user,
  registered_at timestamptz NOT NULL DEFAULT now(),
  auto_reconcile boolean NOT NULL DEFAULT false
);
CREATE TABLE shared_payment.settlement_expectations (
  project_id text NOT NULL,
  resource_id text NOT NULL,
  available_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,resource_id)
);
CREATE TABLE shared_payment.earnings_withdrawals (
  project_id text NOT NULL,
  request_id uuid NOT NULL,
  allocation_id text UNIQUE NOT NULL REFERENCES shared_payment.payout_allocations(id),
  fingerprint text NOT NULL,
  PRIMARY KEY(project_id,request_id)
);
ALTER TABLE shared_payment.payout_allocations DROP CONSTRAINT payout_allocations_resource_type_check,
  ADD CONSTRAINT payout_allocations_resource_type_check CHECK(resource_type IN ('intent','checkout','payment_link','earnings'));
ALTER TABLE shared_payment.marketplace_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_payment.settlement_expectations ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_payment.earnings_withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.marketplace_policies,shared_payment.settlement_expectations,shared_payment.earnings_withdrawals FROM PUBLIC,anon,authenticated,payments_runtime;
GRANT SELECT ON shared_payment.marketplace_policies,shared_payment.earnings_withdrawals TO payments_runtime;
GRANT SELECT,INSERT,UPDATE ON shared_payment.settlement_expectations TO payments_runtime;
CREATE POLICY policy_read ON shared_payment.marketplace_policies FOR SELECT TO payments_runtime USING(true);
CREATE POLICY earnings_read ON shared_payment.earnings_withdrawals FOR SELECT TO payments_runtime USING(true);
CREATE POLICY expectation_access ON shared_payment.settlement_expectations TO payments_runtime USING(true) WITH CHECK(true);

CREATE FUNCTION shared_payment.check_marketplace_policy() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF NOT EXISTS(SELECT FROM shared_payment.finance_requests WHERE id=NEW.policy_id AND approved AND kind='policy'
    AND environment='live' AND rules->>'scope'='project' AND rules->>'refund'='retain')
    OR EXISTS(SELECT FROM shared_payment.payment_prices p JOIN shared_payment.finance_entries e
      USING(environment,project_id,resource_id) WHERE p.policy->>'id'=NEW.policy_id::text AND e.kind='settlement')
    THEN RAISE EXCEPTION 'Approved project policy without previous settlements required'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_marketplace BEFORE INSERT ON shared_payment.marketplace_policies
  FOR EACH ROW EXECUTE FUNCTION shared_payment.check_marketplace_policy();

CREATE FUNCTION shared_payment.price_charge(amount bigint, price jsonb) RETURNS bigint
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT least((price#>>'{rules,maximum}')::bigint,greatest(coalesce((price#>>'{rules,minimum}')::bigint,0),
    round(amount::numeric*coalesce((price->>'bps')::int,0)/10000)+coalesce((price->>'fixed')::bigint,0)))
$$;
CREATE OR REPLACE FUNCTION shared_payment.finance_decide(env text, project text, actor text, request_id uuid, accept boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  r shared_payment.finance_requests%ROWTYPE;
  principal bigint;
  held numeric;
  losses numeric;
  settled numeric;
  commission bigint := 0;
  price jsonb;
  credit bigint;
  previous bigint;
  returned bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  SELECT * INTO STRICT r FROM shared_payment.finance_requests WHERE id=request_id AND environment=env
    AND project_id=project AND approved IS NULL FOR UPDATE;
  IF actor IS NULL OR length(trim(actor))<3 OR accept IS NULL OR actor='paymongo-import' THEN RAISE EXCEPTION 'Reviewer required'; END IF;
  UPDATE shared_payment.finance_requests SET approved=accept,reviewed_by=actor,reviewed_at=clock_timestamp() WHERE id=r.id;
  IF NOT accept OR r.kind='policy' THEN RETURN; END IF;
  SELECT amount_minor INTO STRICT principal FROM shared_payment.resource_owners
    WHERE environment=env AND project_id=project AND resource_id=r.resource_id AND resource_type='payment'
      AND merchant_account_id='parent' AND currency='PHP' AND amount_minor>0 FOR SHARE;
  SELECT coalesce(sum(delta) FILTER(WHERE kind='settlement'),0),
    coalesce(-sum(delta) FILTER(WHERE kind IN ('reserve','release')),0),
    coalesce(-sum(delta) FILTER(WHERE kind IN ('refund','dispute','recovery')),0)
  INTO settled,held,losses FROM shared_payment.finance_entries
    WHERE environment=env AND merchant_account_id='parent' AND project_id=project AND resource_id=r.resource_id;
  IF (r.kind='settlement' AND settled+r.amount>principal) OR (r.kind='reserve' AND held+r.amount>principal)
    OR (r.kind='release' AND r.amount>held) OR (r.kind='recovery' AND r.amount>losses)
    OR (r.kind IN ('refund','dispute') AND losses+r.amount>principal)
    THEN RAISE EXCEPTION 'Amount exceeds remaining entitlement'; END IF;
  IF r.kind='settlement' THEN
    SELECT coalesce(s.policy,shared_payment.pricing_at(env,project,p.created_at),'{}') INTO price
      FROM shared_payment.resource_owners p LEFT JOIN shared_payment.payment_prices s
        ON s.environment=p.environment AND s.project_id=p.project_id AND s.resource_id=p.resource_id
      WHERE p.environment=env AND p.project_id=project AND p.resource_type='payment' AND p.resource_id=r.resource_id;
    commission := shared_payment.price_charge(r.amount,price);
    IF coalesce(commission,0)+r.fee>r.amount THEN RAISE EXCEPTION 'Fees exceed principal'; END IF;
    IF EXISTS(SELECT FROM shared_payment.marketplace_policies WHERE policy_id::text=price->>'id') THEN commission:=0; END IF;
  END IF;
  INSERT INTO shared_payment.finance_entries(environment,merchant_account_id,project_id,source_id,kind,resource_id,amount,effective_at,evidence,requested_by,approved_by)
    SELECT env,'parent',project,r.source_id,v.kind,r.resource_id,v.amount,r.effective_at,r.evidence,r.requested_by,actor
    FROM (VALUES (r.kind,r.amount),('processing_fee',r.fee),('commission',commission)) v(kind,amount)
    WHERE v.amount>0;
  IF r.kind IN ('settlement','refund') AND EXISTS(SELECT FROM shared_payment.payment_prices
    WHERE environment=env AND project_id=project AND resource_id=r.resource_id AND policy#>>'{rules,refund}'='proportional') THEN
    SELECT coalesce(sum(amount) FILTER(WHERE kind='commission' AND amount>0),0),
      coalesce(-sum(amount) FILTER(WHERE kind='commission' AND amount<0),0),
      coalesce(sum(amount) FILTER(WHERE kind='refund'),0)
      INTO commission,previous,returned FROM shared_payment.finance_entries
      WHERE environment=env AND project_id=project AND resource_id=r.resource_id AND merchant_account_id='parent';
    credit:=round(commission::numeric*least(returned,principal)/principal)-previous;
    IF credit>0 THEN
      INSERT INTO shared_payment.finance_entries(environment,merchant_account_id,project_id,source_id,kind,resource_id,amount,effective_at,evidence,requested_by,approved_by)
        VALUES(env,'parent',project,'refund-credit:'||r.id,'commission',r.resource_id,-credit,r.effective_at,r.evidence,r.requested_by,actor);
    END IF;
  END IF;
END $$;

CREATE VIEW shared_payment.project_settlements WITH (security_invoker=true) AS
SELECT p.environment,p.project_id,p.resource_id,p.created_at,p.amount_minor AS gross,
  CASE WHEN m.policy_id IS NULL THEN 0 ELSE shared_payment.price_charge(p.amount_minor,s.policy) END AS earnings,
  x.available_at,j.settled_at,j.processing,
  CASE WHEN j.settled_at IS NOT NULL THEN 'settled'
    WHEN EXISTS(SELECT FROM shared_payment.finance_requests f WHERE f.environment=p.environment
      AND f.project_id=p.project_id AND f.resource_id=p.resource_id AND f.kind='settlement' AND f.approved IS NOT TRUE)
      THEN 'review' ELSE 'pending' END AS status
FROM shared_payment.resource_owners p
LEFT JOIN shared_payment.payment_prices s USING(environment,project_id,resource_id)
LEFT JOIN shared_payment.marketplace_policies m ON m.policy_id::text=s.policy->>'id'
LEFT JOIN shared_payment.settlement_expectations x ON p.environment='live' AND x.project_id=p.project_id AND x.resource_id=p.resource_id
LEFT JOIN LATERAL (
  SELECT max(e.effective_at) FILTER(WHERE kind='settlement') AS settled_at,
    coalesce(sum(e.amount) FILTER(WHERE kind='processing_fee'),0) AS processing
  FROM shared_payment.finance_entries e WHERE e.environment=p.environment AND e.project_id=p.project_id
    AND e.resource_id=p.resource_id AND e.merchant_account_id='parent'
) j ON true
WHERE p.resource_type='payment' AND p.status IN ('paid','refunded','partially_refunded')
  AND p.currency='PHP' AND p.merchant_account_id='parent';
GRANT SELECT ON shared_payment.project_settlements TO payments_runtime;

CREATE FUNCTION shared_payment.earnings_balance(env text, project text) RETURNS jsonb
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
    'marketplace',EXISTS(SELECT FROM shared_payment.marketplace_policies
      WHERE policy_id::text=shared_payment.pricing_at(env,project,now())->>'id'))
  FROM income,allocations,funds
$$;
REVOKE ALL ON FUNCTION shared_payment.earnings_balance(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.earnings_balance(text,text) TO payments_runtime;

CREATE FUNCTION shared_payment.request_earnings(project text,org text,service text,payee text,principal bigint,request uuid)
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
  IF principal NOT BETWEEN 10000 AND 5000000 OR principal>(shared_payment.earnings_balance('live',project)->>'available')::bigint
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
CREATE FUNCTION shared_payment.reconcile_marketplace(project text, request uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF NOT EXISTS (
    SELECT FROM shared_payment.finance_requests f JOIN shared_payment.resource_owners p
      USING(environment,project_id,resource_id,merchant_account_id)
    JOIN shared_payment.payment_prices s USING(environment,project_id,resource_id)
    JOIN shared_payment.marketplace_policies m ON s.policy->>'id'=m.policy_id::text AND m.auto_reconcile
    WHERE f.id=request AND f.environment='live' AND f.project_id=project AND f.requested_by='paymongo-import'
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

CREATE FUNCTION shared_payment.guard_earnings_payout() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF NOT EXISTS(SELECT FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payees p
      ON p.id=NEW.payee_id AND p.project_id=w.project_id AND p.environment='live'
      JOIN shared_payment.payouts t ON t.id=NEW.payout_id AND t.payee_id=p.id AND t.project_id=p.project_id
      WHERE w.allocation_id=NEW.id AND w.project_id=NEW.project_id AND t.gross=NEW.amount
        AND w.fingerprint=shared_payment.pilot_fingerprint(p) AND coalesce(p.destination_hold_until,now())<=now())
    OR (SELECT coalesce(sum(delta),0) FROM shared_payment.finance_entries WHERE environment='live'
      AND project_id=NEW.project_id AND merchant_account_id='parent' AND effective_at<=now())
      < (SELECT coalesce(sum(net+fee),0) FROM shared_payment.payouts WHERE environment='live'
        AND project_id=NEW.project_id AND merchant_account_id='parent' AND status<>'failed')
      + (SELECT coalesce(sum(amount),0) FROM shared_payment.payout_allocations WHERE environment='live'
        AND project_id=NEW.project_id AND merchant_account_id='parent' AND id<>NEW.id AND NOT template AND status IN ('held','released'))
    THEN RAISE EXCEPTION 'Earnings destination changed or merchant funds required'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_earnings_payout BEFORE UPDATE OF status ON shared_payment.payout_allocations
  FOR EACH ROW WHEN (NEW.resource_type='earnings' AND NEW.status='pooled')
  EXECUTE FUNCTION shared_payment.guard_earnings_payout();
COMMIT;
