BEGIN;
CREATE TABLE shared_payment.payout_pilots (
  request_id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  payee_id text NOT NULL,
  gross bigint NOT NULL CHECK (gross BETWEEN 10000 AND 5000000),
  fingerprint text NOT NULL,
  requested_by text NOT NULL,
  approved_by text NOT NULL CHECK (lower(trim(approved_by))<>lower(trim(requested_by))),
  expires_at timestamptz NOT NULL,
  payout_id text UNIQUE,
  revoked_at timestamptz
);
ALTER TABLE shared_payment.payout_pilots ENABLE ROW LEVEL SECURITY;
CREATE POLICY pilot_read ON shared_payment.payout_pilots FOR SELECT TO payments_runtime USING(true);
REVOKE ALL ON shared_payment.payout_pilots FROM PUBLIC,payments_runtime;
GRANT SELECT ON shared_payment.payout_pilots TO payments_runtime;
CREATE INDEX pilot_project ON shared_payment.payout_pilots(project_id,expires_at);

CREATE FUNCTION shared_payment.pilot_fingerprint(p shared_payment.payees) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(p.id,p.project_id,p.destination,extract(epoch FROM p.verified_at),
    p.verified_by,p.verification_method,p.verification_reference,extract(epoch FROM p.destination_hold_until),
    (SELECT jsonb_build_array(s.transfer_fee,s.cash_out_fee_bearer,s.updated_at AT TIME ZONE 'UTC')
      FROM shared_payment.project_payout_settings s WHERE s.environment=p.environment AND s.project_id=p.project_id))::text,'UTF8')),'hex')
$$;

CREATE FUNCTION shared_payment.approve_pilot(project text, request text, payee text, principal bigint,
  fingerprint text, requester text, reviewer text, hours integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE expiry timestamptz := clock_timestamp()+make_interval(hours=>hours);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF EXISTS(SELECT FROM shared_payment.payout_pilots WHERE request_id=request AND project_id=project
      AND payee_id=payee AND gross=principal AND approved_by=reviewer AND requested_by=requester) THEN RETURN; END IF;
  IF hours NOT BETWEEN 1 AND 24 OR NOT EXISTS(SELECT FROM shared_payment.payees p
    WHERE p.environment='live' AND p.project_id=project AND p.id=payee AND p.status='active'
    AND p.verified_at<=now() AND p.destination IS NOT NULL AND shared_payment.pilot_fingerprint(p)=fingerprint)
    OR NOT EXISTS(SELECT FROM shared_payment.merchant_accounts WHERE environment='live' AND id='parent'
      AND wallet_account_number IS NOT NULL AND wallet_account_name IS NOT NULL AND status='active')
    OR EXISTS(SELECT FROM shared_payment.finance_controls WHERE environment='live' AND project_id=project AND linked_required)
    OR EXISTS(SELECT FROM shared_payment.payout_pilots WHERE project_id=project AND revoked_at IS NULL
      AND payout_id IS NULL AND expires_at>now())
    THEN RAISE EXCEPTION 'Pilot unavailable'; END IF;
  INSERT INTO shared_payment.payout_pilots(request_id,project_id,payee_id,gross,fingerprint,requested_by,approved_by,expires_at)
    VALUES(request,project,payee,principal,fingerprint,requester,reviewer,expiry);
  INSERT INTO shared_payment.finance_controls(environment,project_id,merchant_account_id,approved_until)
    VALUES('live',project,'parent',expiry) ON CONFLICT(environment,project_id,merchant_account_id)
    DO UPDATE SET approved_until=expiry;
  INSERT INTO shared_payment.project_feature_settings(environment,project_id,feature,enabled,updated_by)
    VALUES('live',project,'payouts_sending',true,reviewer) ON CONFLICT(environment,project_id,feature)
    DO UPDATE SET enabled=true,updated_by=reviewer,updated_at=now();
END $$;
REVOKE ALL ON FUNCTION shared_payment.approve_pilot(text,text,text,bigint,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.approve_pilot(text,text,text,bigint,text,text,text,integer) TO payments_runtime;

CREATE FUNCTION shared_payment.consume_pilot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.environment<>'live' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  IF NEW.trigger<>'cash_out' OR NEW.merchant_account_id<>'parent' OR NEW.status<>'draft'
    OR NOT EXISTS(SELECT FROM shared_payment.project_feature_settings WHERE environment='live' AND project_id=NEW.project_id
      AND feature='payouts_sending' AND enabled FOR UPDATE) THEN RAISE EXCEPTION 'Live payout requires approved cash-out'; END IF;
  UPDATE shared_payment.payout_pilots a SET payout_id=NEW.id FROM shared_payment.payees p
    WHERE a.project_id=NEW.project_id AND a.payee_id=NEW.payee_id AND a.gross=NEW.gross
    AND a.expires_at>clock_timestamp() AND a.payout_id IS NULL AND a.revoked_at IS NULL
    AND p.environment='live' AND p.project_id=a.project_id AND p.id=a.payee_id AND p.destination=NEW.destination
    AND p.status='active' AND p.verified_at<=now() AND shared_payment.pilot_fingerprint(p)=a.fingerprint;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing or stale payout approval'; END IF;
  UPDATE shared_payment.finance_controls SET approved_until=NULL WHERE environment='live' AND project_id=NEW.project_id
    AND merchant_account_id='parent';
  RETURN NEW;
END $$;
CREATE TRIGGER consume_pilot BEFORE INSERT ON shared_payment.payouts FOR EACH ROW EXECUTE FUNCTION shared_payment.consume_pilot();

CREATE FUNCTION shared_payment.revoke_pilot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.environment='live' AND NEW.feature='payouts_sending' AND NOT NEW.enabled THEN
    UPDATE shared_payment.payout_pilots SET revoked_at=now() WHERE project_id=NEW.project_id AND payout_id IS NULL AND revoked_at IS NULL;
    UPDATE shared_payment.finance_controls SET approved_until=NULL WHERE environment='live' AND project_id=NEW.project_id AND merchant_account_id='parent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_pilot AFTER UPDATE ON shared_payment.project_feature_settings FOR EACH ROW EXECUTE FUNCTION shared_payment.revoke_pilot();
COMMIT;
