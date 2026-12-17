BEGIN;
ALTER TABLE shared_payment.project_payout_settings
  ADD COLUMN sponsored_weekday integer CHECK(sponsored_weekday BETWEEN 1 AND 7),
  ADD COLUMN sponsored_hour integer CHECK(sponsored_hour BETWEEN 0 AND 23),
  ADD COLUMN sponsor_limit bigint CHECK(sponsor_limit BETWEEN 0 AND 5000000),
  ADD CONSTRAINT weekly_terms CHECK(num_nonnulls(sponsored_weekday,sponsored_hour,sponsor_limit) IN (0,3));
ALTER TABLE shared_payment.payee_cashout_requests
  ADD COLUMN weekly_period date,
  ADD COLUMN rejected_by text,
  ADD COLUMN approval_id text REFERENCES shared_payment.payout_pilots(request_id),
  ADD UNIQUE(project_id,payee_id,weekly_period);
ALTER TABLE shared_payment.earnings_withdrawals
  ADD COLUMN rejected_by text,
  ADD COLUMN approval_id text REFERENCES shared_payment.payout_pilots(request_id);
ALTER TABLE shared_payment.payouts ADD COLUMN sponsored_fee bigint NOT NULL DEFAULT 0 CHECK(sponsored_fee BETWEEN 0 AND fee);

CREATE FUNCTION shared_payment.prepare_weekly_cashouts() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  local_time timestamp:=now() AT TIME ZONE 'Asia/Manila';
  candidate record;
  prepared integer:=0;
  n integer;
BEGIN
  FOR candidate IN
    SELECT p.*,s.on_demand_daily_cap AS cap,s.on_demand_minimum AS minimum,s.minimum_payout AS receipt,
      s.settlement_hold_days AS days
    FROM shared_payment.project_payout_settings s JOIN shared_payment.payees p USING(environment,project_id)
    WHERE s.environment='live' AND s.sponsored_weekday=extract(isodow FROM local_time)
      AND s.sponsored_hour<=extract(hour FROM local_time) AND s.transfer_fee<=s.sponsor_limit
      AND s.scheduled_fee_bearer='platform' AND s.on_demand_minimum IS NOT NULL
      AND p.verified_at<=now() AND p.status='active' AND p.destination IS NOT NULL
      AND coalesce(p.destination_hold_until,now())<=now()
      AND NOT EXISTS(SELECT FROM shared_payment.project_beneficiaries b WHERE b.payee_id=p.id AND b.approved AND b.retired_at IS NULL)
      AND NOT EXISTS(SELECT FROM shared_payment.payee_adjustments a WHERE a.payee_id=p.id AND a.payout_id IS NULL AND a.voided_at IS NULL)
    ORDER BY p.id FOR UPDATE OF p SKIP LOCKED
  LOOP
    IF EXISTS(SELECT FROM shared_payment.payee_cashout_requests WHERE payee_id=candidate.id AND payout_id IS NULL
        AND rejected_by IS NULL AND expires_at>now()) THEN CONTINUE; END IF;
    INSERT INTO shared_payment.payee_cashout_requests(project_id,request_id,payee_id,service_id,gross,fingerprint,weekly_period)
      SELECT candidate.project_id,gen_random_uuid(),candidate.id,'weekly',sum(a.amount),
        shared_payment.pilot_fingerprint(p),date_trunc('week',local_time)::date
      FROM shared_payment.payees p JOIN shared_payment.payout_allocations a ON p.id=a.payee_id
      WHERE p.id=candidate.id AND a.environment='live' AND a.project_id=candidate.project_id
        AND a.merchant_account_id='parent' AND NOT a.template AND a.status='released' AND a.resource_type<>'earnings'
        AND coalesce(a.held_at,a.created_at)<=now()-candidate.days*interval '24 hours'
        AND EXISTS(SELECT FROM shared_payment.finance_entries e WHERE e.environment='live' AND e.project_id=a.project_id
          AND e.resource_id=a.payment_id AND e.merchant_account_id='parent' AND e.kind='settlement' AND e.effective_at<=now())
      GROUP BY p.id HAVING sum(a.amount) BETWEEN greatest(10000,candidate.minimum,candidate.receipt) AND least(candidate.cap,5000000)
      ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS n=ROW_COUNT;
    prepared:=prepared+n;
  END LOOP;
  RETURN prepared;
END $$;
REVOKE ALL ON FUNCTION shared_payment.prepare_weekly_cashouts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.prepare_weekly_cashouts() TO payments_runtime;

CREATE FUNCTION shared_payment.review_withdrawal(project text, decision_id text, payee text, principal bigint,
  destination_hash text, requester text, reviewer text, hours integer, withdrawal uuid, is_project boolean, accept boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  allocation text;
  prior text;
  rejected text;
BEGIN
  IF lower(trim(requester))=lower(trim(reviewer)) OR reviewer IS NULL OR requester IS NULL THEN RAISE EXCEPTION 'Independent reviewer required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF is_project THEN
    SELECT w.allocation_id,w.approval_id,w.rejected_by INTO STRICT allocation,prior,rejected
      FROM shared_payment.earnings_withdrawals w JOIN shared_payment.payout_allocations a ON a.id=w.allocation_id
      WHERE w.project_id=project AND w.request_id=withdrawal AND a.project_id=project AND a.environment='live'
        AND a.payee_id=payee AND a.amount=principal AND w.fingerprint=destination_hash AND a.status IN ('released','cancelled')
      FOR UPDATE;
  ELSE
    SELECT approval_id,rejected_by INTO STRICT prior,rejected FROM shared_payment.payee_cashout_requests
      WHERE project_id=project AND request_id=withdrawal AND payee_id=payee AND gross=principal AND fingerprint=destination_hash
        AND payout_id IS NULL AND expires_at>now() FOR UPDATE;
  END IF;
  IF accept AND prior=decision_id OR NOT accept AND rejected=reviewer THEN RETURN; END IF;
  IF rejected IS NOT NULL OR EXISTS(SELECT FROM shared_payment.payout_pilots WHERE project_id=project AND payee_id=payee
    AND payout_id IS NULL AND revoked_at IS NULL AND expires_at>now()) THEN RAISE EXCEPTION 'Already reviewed'; END IF;
  IF accept THEN
    PERFORM shared_payment.approve_pilot(project,decision_id,payee,principal,destination_hash,requester,reviewer,hours);
  END IF;
  IF is_project THEN
    UPDATE shared_payment.earnings_withdrawals SET approval_id=CASE WHEN accept THEN decision_id END,
      rejected_by=CASE WHEN NOT accept THEN reviewer END WHERE project_id=project AND request_id=withdrawal;
    IF NOT accept THEN
      UPDATE shared_payment.payout_allocations SET status='cancelled' WHERE id=allocation AND status='released';
      IF NOT FOUND THEN RAISE EXCEPTION 'Reservation not open'; END IF;
    END IF;
  ELSE
    UPDATE shared_payment.payee_cashout_requests SET approval_id=CASE WHEN accept THEN decision_id END,
      rejected_by=CASE WHEN NOT accept THEN reviewer END WHERE project_id=project AND request_id=withdrawal;
    IF accept THEN
      UPDATE shared_payment.payout_pilots a SET expires_at=least(a.expires_at,r.expires_at)
        FROM shared_payment.payee_cashout_requests r WHERE a.request_id=decision_id AND r.approval_id=a.request_id;
    END IF;
  END IF;
END $$;
REVOKE ALL ON FUNCTION shared_payment.review_withdrawal(text,text,text,bigint,text,text,text,integer,uuid,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.review_withdrawal(text,text,text,bigint,text,text,text,integer,uuid,boolean,boolean) TO payments_runtime;

CREATE FUNCTION shared_payment.apply_sponsorship() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  NEW.sponsored_fee:=0;
  IF NEW.environment='live' AND EXISTS(SELECT FROM shared_payment.payee_cashout_requests r JOIN shared_payment.payout_pilots a
      ON a.request_id=r.approval_id WHERE a.payout_id=NEW.id AND r.weekly_period IS NOT NULL AND r.rejected_by IS NULL) THEN
    IF NEW.net<>NEW.gross OR NOT EXISTS(SELECT FROM shared_payment.project_payout_settings s WHERE s.environment='live'
      AND s.project_id=NEW.project_id AND s.sponsored_weekday IS NOT NULL AND s.sponsor_limit>=NEW.fee
      AND s.transfer_fee=NEW.fee AND s.scheduled_fee_bearer='platform') THEN RAISE EXCEPTION 'Weekly terms changed'; END IF;
    NEW.sponsored_fee:=NEW.fee;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sponsor_after_approval BEFORE INSERT ON shared_payment.payouts
  FOR EACH ROW EXECUTE FUNCTION shared_payment.apply_sponsorship();
CREATE OR REPLACE FUNCTION shared_payment.match_payee_cashout() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE shared_payment.payee_cashout_requests r SET payout_id=NEW.id FROM shared_payment.payout_pilots a
    WHERE a.payout_id=NEW.id AND a.request_id=r.approval_id AND r.project_id=NEW.project_id AND r.payee_id=NEW.payee_id
      AND r.gross=NEW.gross AND r.payout_id IS NULL AND r.rejected_by IS NULL AND r.fingerprint=a.fingerprint;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION shared_payment.request_payee_cashout(project text,org text,service text,payee text,principal bigint,request uuid)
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
  IF EXISTS(SELECT FROM shared_payment.payee_cashout_requests WHERE payee_id=payee AND payout_id IS NULL AND rejected_by IS NULL AND expires_at>now())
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
    -coalesce((SELECT sum(net+fee-sponsored_fee) FROM shared_payment.payouts WHERE environment=env AND project_id=project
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
CREATE OR REPLACE FUNCTION shared_payment.guard_earnings_payout() RETURNS trigger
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
      < (SELECT coalesce(sum(net+fee-sponsored_fee),0) FROM shared_payment.payouts WHERE environment='live'
        AND project_id=NEW.project_id AND merchant_account_id='parent' AND status<>'failed')
      + (SELECT coalesce(sum(amount),0) FROM shared_payment.payout_allocations WHERE environment='live'
        AND project_id=NEW.project_id AND merchant_account_id='parent' AND id<>NEW.id AND NOT template AND status IN ('held','released'))
    THEN RAISE EXCEPTION 'Earnings destination changed or merchant funds required'; END IF;
  RETURN NEW;
END $$;
COMMIT;
