BEGIN;
CREATE TABLE shared_payment.finance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment text NOT NULL CHECK(environment IN ('test','live')),
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  merchant_account_id text NOT NULL DEFAULT 'parent' CHECK(merchant_account_id='parent'),
  source_id text NOT NULL,
  resource_id text,
  kind text NOT NULL CHECK(kind IN ('policy','settlement','refund','dispute','recovery','reserve','release','processing_fee','manual_payout')),
  amount bigint NOT NULL CHECK(amount BETWEEN 0 AND 9007199254740991),
  fee bigint NOT NULL DEFAULT 0 CHECK(fee>=0 AND fee<=amount),
  bps integer NOT NULL DEFAULT 0 CHECK(bps BETWEEN 0 AND 10000),
  fixed bigint NOT NULL DEFAULT 0 CHECK(fixed BETWEEN 0 AND 9007199254740991),
  evidence text NOT NULL CHECK(length(trim(evidence)) BETWEEN 3 AND 400),
  requested_by text NOT NULL,
  effective_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by text CHECK(lower(trim(reviewed_by))<>lower(trim(requested_by))),
  reviewed_at timestamptz,
  approved boolean,
  UNIQUE(environment,merchant_account_id,source_id,kind)
);
ALTER TABLE shared_payment.finance_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.finance_requests FROM PUBLIC,payments_runtime;
CREATE INDEX finance_review_project ON shared_payment.finance_requests(environment,project_id,created_at DESC);
CREATE POLICY requests_read ON shared_payment.finance_requests FOR SELECT TO payments_runtime USING(true);
GRANT SELECT ON shared_payment.finance_requests TO payments_runtime;

CREATE FUNCTION shared_payment.finance_propose(env text, project text, actor text, item jsonb)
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
  INSERT INTO shared_payment.finance_requests(environment,project_id,source_id,resource_id,kind,amount,fee,bps,fixed,evidence,requested_by,effective_at)
    VALUES(env,project,source,payment.resource_id,event,coalesce((item->>'amount')::bigint,0),
      coalesce((item->>'fee')::bigint,0),coalesce((item->>'bps')::integer,0),
      coalesce((item->>'fixed')::bigint,0),item->>'evidence',actor,effective)
    ON CONFLICT DO NOTHING RETURNING id INTO result;
  IF result IS NULL AND NOT EXISTS (SELECT FROM shared_payment.finance_requests r WHERE
    r.environment=env AND r.project_id=project AND r.source_id=source AND r.kind=event
    AND r.resource_id IS NOT DISTINCT FROM payment.resource_id AND r.amount=coalesce((item->>'amount')::bigint,0)
    AND r.fee=coalesce((item->>'fee')::bigint,0) AND r.bps=coalesce((item->>'bps')::integer,0)
    AND r.fixed=coalesce((item->>'fixed')::bigint,0) AND r.evidence=item->>'evidence')
    THEN RAISE EXCEPTION 'Conflicting finance evidence'; END IF;
  RETURN result;
END $$;

CREATE FUNCTION shared_payment.finance_decide(env text, project text, actor text, request_id uuid, accept boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  r shared_payment.finance_requests%ROWTYPE;
  principal bigint;
  held numeric;
  losses numeric;
  settled numeric;
  commission bigint := 0;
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
    SELECT round(r.amount::numeric*f.bps/10000)+f.fixed INTO commission FROM shared_payment.finance_requests f
      JOIN shared_payment.resource_owners p ON p.environment=f.environment AND p.project_id=f.project_id
      AND p.resource_type='payment' AND p.resource_id=r.resource_id
      WHERE f.environment=env AND f.project_id=project AND f.kind='policy' AND f.approved AND f.reviewed_at<=p.created_at
      ORDER BY f.reviewed_at DESC LIMIT 1;
    IF coalesce(commission,0)+r.fee>r.amount THEN RAISE EXCEPTION 'Fees exceed principal'; END IF;
  END IF;
  INSERT INTO shared_payment.finance_entries(environment,merchant_account_id,project_id,source_id,kind,resource_id,amount,effective_at,evidence,requested_by,approved_by)
    SELECT env,'parent',project,r.source_id,v.kind,r.resource_id,v.amount,r.effective_at,r.evidence,r.requested_by,actor
    FROM (VALUES (r.kind,r.amount),('processing_fee',r.fee),('commission',commission)) v(kind,amount)
    WHERE v.amount>0;
END $$;
REVOKE ALL ON FUNCTION shared_payment.finance_propose(text,text,text,jsonb), shared_payment.finance_decide(text,text,text,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.finance_propose(text,text,text,jsonb), shared_payment.finance_decide(text,text,text,uuid,boolean) TO payments_runtime;
CREATE TABLE shared_payment.dispute_inbox (
  environment text NOT NULL CHECK(environment IN ('test','live')),
  event_id text NOT NULL,
  dispute_id text NOT NULL,
  event_type text NOT NULL CHECK(event_type IN ('dispute.created','dispute.resolved','dispute.updated')),
  provider_payment_id text,
  status text NOT NULL,
  amount bigint NOT NULL CHECK(amount>0),
  currency text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(environment,event_id)
);
ALTER TABLE shared_payment.dispute_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.dispute_inbox FROM PUBLIC,payments_runtime;
GRANT SELECT,INSERT ON shared_payment.dispute_inbox TO payments_runtime;
CREATE POLICY dispute_read ON shared_payment.dispute_inbox FOR SELECT TO payments_runtime USING(true);
CREATE POLICY dispute_insert ON shared_payment.dispute_inbox FOR INSERT TO payments_runtime WITH CHECK(true);
COMMIT;
