BEGIN;
ALTER TABLE shared_payment.finance_requests ADD COLUMN rules jsonb NOT NULL DEFAULT '{}';
ALTER TABLE shared_payment.project_codes ADD COLUMN registered_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX pricing_lookup ON shared_payment.finance_requests(environment,project_id,reviewed_at DESC) WHERE kind='policy' AND approved;
CREATE FUNCTION shared_payment.pricing_at(env text,project text,at_time timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH selected AS (
    SELECT f.* FROM shared_payment.finance_requests f
    WHERE f.kind='policy' AND f.approved AND f.environment=env AND f.reviewed_at<=at_time
      AND ((f.project_id=project AND coalesce(f.rules->>'scope','project')='project')
        OR (f.rules->>'scope'='newProjects' AND EXISTS(SELECT FROM shared_payment.project_codes c
          WHERE c.project_id=project AND c.registered_at>=greatest(f.reviewed_at,(f.rules->>'start')::timestamptz))))
      AND coalesce((f.rules->>'start')::timestamptz,'-infinity')<=at_time
      AND coalesce((f.rules->>'end')::timestamptz,'infinity')>at_time
    ORDER BY (f.rules->>'scope'='newProjects') IS TRUE, f.reviewed_at DESC,f.id DESC LIMIT 1
  )
  SELECT jsonb_build_object('id',id,'rules',rules,'fixed',fixed::text,'bps',
    CASE WHEN rules ? 'tierAt' AND (SELECT coalesce(sum(amount),0) FROM shared_payment.finance_entries
      WHERE project_id=project AND environment=env AND kind='settlement' AND recorded_at<at_time
      AND recorded_at>=date_trunc('month',at_time AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila')
      >=(rules->>'tierAt')::bigint THEN (rules->>'tierBps')::int ELSE bps END)
  FROM selected
$$;
REVOKE ALL ON FUNCTION shared_payment.pricing_at(text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.pricing_at(text,text,timestamptz) TO payments_runtime;

CREATE TABLE shared_payment.payment_prices (
  environment text NOT NULL, project_id text NOT NULL, resource_id text NOT NULL,
  policy jsonb NOT NULL, PRIMARY KEY(environment,project_id,resource_id)
);
ALTER TABLE shared_payment.payment_prices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.payment_prices FROM PUBLIC,payments_runtime;
GRANT SELECT ON shared_payment.payment_prices TO payments_runtime;
CREATE POLICY prices_read ON shared_payment.payment_prices FOR SELECT TO payments_runtime USING(true);
CREATE FUNCTION shared_payment.capture_price() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO shared_payment.payment_prices VALUES(NEW.environment,NEW.project_id,NEW.resource_id,
    coalesce(shared_payment.pricing_at(NEW.environment,NEW.project_id,NEW.created_at),'{}'));
  RETURN NEW;
END $$;
CREATE TRIGGER capture_price AFTER INSERT ON shared_payment.resource_owners FOR EACH ROW
  WHEN (NEW.resource_type='payment' AND NEW.project_id IS NOT NULL) EXECUTE FUNCTION shared_payment.capture_price();
CREATE OR REPLACE FUNCTION shared_payment.finance_propose(env text, project text, actor text, item jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  payment shared_payment.resource_owners%ROWTYPE;
  result uuid;
  event text := item->>'kind';
  provider boolean := actor='paymongo-import';
  source text := CASE WHEN provider THEN 'paymongo:'||(item->>'source') ELSE 'manual:'||(item->>'source') END;
  effective timestamptz := CASE WHEN provider THEN (item->>'effective')::timestamptz ELSE now() END;
BEGIN
  IF length(trim(actor))<3 OR length(source)>190 OR effective>now() OR
    (provider AND event NOT IN ('settlement','refund','dispute')) OR
    (NOT provider AND event='settlement') THEN RAISE EXCEPTION 'Invalid finance request'; END IF;
  IF event<>'policy' THEN
    SELECT * INTO STRICT payment FROM shared_payment.resource_owners
    WHERE environment=env AND project_id=project AND merchant_account_id='parent'
      AND resource_type='payment' AND resource_id=item->>'resourceId' AND currency='PHP'
      AND status IN ('paid','refunded','partially_refunded') AND amount_minor>0;
    IF (item->>'amount')::bigint<=0 OR (event='settlement' AND (item->>'amount')::bigint<>payment.amount_minor)
      THEN RAISE EXCEPTION 'Payment amount mismatch'; END IF;
  END IF;
  INSERT INTO shared_payment.finance_requests(environment,project_id,source_id,resource_id,kind,amount,fee,bps,fixed,evidence,requested_by,effective_at,rules)
    VALUES(env,project,source,payment.resource_id,event,coalesce((item->>'amount')::bigint,0),
      coalesce((item->>'fee')::bigint,0),coalesce((item->>'bps')::integer,0),
      coalesce((item->>'fixed')::bigint,0),item->>'evidence',actor,effective,coalesce(item->'rules','{}'))
    ON CONFLICT DO NOTHING RETURNING id INTO result;
  IF result IS NULL AND NOT EXISTS (SELECT FROM shared_payment.finance_requests r WHERE
    r.environment=env AND r.project_id=project AND r.source_id=source AND r.kind=event
    AND r.resource_id IS NOT DISTINCT FROM payment.resource_id AND r.amount=coalesce((item->>'amount')::bigint,0)
    AND r.fee=coalesce((item->>'fee')::bigint,0) AND r.bps=coalesce((item->>'bps')::integer,0)
    AND r.fixed=coalesce((item->>'fixed')::bigint,0) AND r.rules=coalesce(item->'rules','{}') AND r.evidence=item->>'evidence')
    THEN RAISE EXCEPTION 'Conflicting finance evidence'; END IF;
  RETURN result;
END $$;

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
    commission := least((price#>>'{rules,maximum}')::bigint,greatest(coalesce((price#>>'{rules,minimum}')::bigint,0),
      round(r.amount::numeric*coalesce((price->>'bps')::int,0)/10000)+coalesce((price->>'fixed')::bigint,0)));
    IF coalesce(commission,0)+r.fee>r.amount THEN RAISE EXCEPTION 'Fees exceed principal'; END IF;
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
ALTER TABLE shared_payment.finance_entries DROP CONSTRAINT finance_entries_amount_check,
  ADD CONSTRAINT finance_entries_amount_check CHECK(amount>0 OR (kind='commission' AND amount<0 AND source_id LIKE 'refund-credit:%'));
COMMIT;
