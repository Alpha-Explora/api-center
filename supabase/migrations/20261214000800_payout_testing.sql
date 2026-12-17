BEGIN;

ALTER TABLE shared_payment.project_payout_settings
  ADD COLUMN skip_test_hold boolean NOT NULL DEFAULT false CHECK (NOT skip_test_hold OR environment='test'),
  ADD COLUMN testing_max integer CHECK (testing_max BETWEEN 10000 AND 50000),
  ADD COLUMN testing_until timestamptz,
  ADD CONSTRAINT testing_window CHECK ((testing_max IS NULL AND testing_until IS NULL) OR
    (environment='live' AND testing_max IS NOT NULL AND testing_until IS NOT NULL AND schedule_weekday IS NULL
     AND NOT immediate AND threshold_centavos IS NULL AND require_payee_verification AND on_demand_minimum IS NOT NULL
     AND testing_max BETWEEN on_demand_minimum AND on_demand_daily_cap));

ALTER TABLE shared_payment.payout_pilots ADD COLUMN testing_window timestamptz;
CREATE UNIQUE INDEX one_test_per_window ON shared_payment.payout_pilots(project_id, testing_window)
  WHERE testing_window IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE shared_payment.hold_policy_events (
  environment text NOT NULL, project_id text NOT NULL, actor text NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  skip_test_hold boolean NOT NULL, testing_max integer, testing_until timestamptz
);
ALTER TABLE shared_payment.hold_policy_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shared_payment.hold_policy_events FROM PUBLIC, payments_runtime;

CREATE FUNCTION shared_payment.hold_policy_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.testing_max IS NULL THEN NEW.testing_until := NULL;
  ELSIF TG_OP='UPDATE' AND OLD.testing_until IS NOT NULL THEN
    IF OLD.testing_until<=clock_timestamp() THEN RAISE EXCEPTION 'Disable expired window before restarting'; END IF;
    NEW.testing_until := OLD.testing_until;
  ELSE NEW.testing_until := clock_timestamp()+interval '24 hours';
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION shared_payment.audit_hold_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.skip_test_hold,OLD.testing_max,OLD.testing_until)
    IS DISTINCT FROM (NEW.skip_test_hold,NEW.testing_max,NEW.testing_until) THEN
    INSERT INTO shared_payment.hold_policy_events(environment,project_id,actor,skip_test_hold,testing_max,testing_until)
      VALUES(NEW.environment,NEW.project_id,NEW.updated_by,NEW.skip_test_hold,NEW.testing_max,NEW.testing_until);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hold_policy_change BEFORE INSERT OR UPDATE ON shared_payment.project_payout_settings
  FOR EACH ROW EXECUTE FUNCTION shared_payment.hold_policy_change();

CREATE TRIGGER audit_hold_policy AFTER INSERT OR UPDATE ON shared_payment.project_payout_settings
  FOR EACH ROW EXECUTE FUNCTION shared_payment.audit_hold_policy();

CREATE FUNCTION shared_payment.approve_hold_exception(project text, request text, payee text, principal bigint,
  fingerprint text, requester text, reviewer text, hours integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE deadline timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:parent',0));
  SELECT s.testing_until INTO deadline FROM shared_payment.project_payout_settings s
    JOIN shared_payment.payees p USING(environment,project_id)
    WHERE s.project_id=project AND s.environment='live' AND p.id=payee
      AND p.destination_hold_until>clock_timestamp() AND p.verified_at>=p.destination_hold_until-interval '24 hours'
      AND lower(trim(p.verified_by))<>lower(trim(requester))
      AND s.testing_until>clock_timestamp() AND principal BETWEEN 10000 AND s.testing_max
      AND principal-CASE WHEN s.cash_out_fee_bearer='payee' THEN s.transfer_fee ELSE 0 END>=s.minimum_payout
    FOR SHARE OF s;
  IF NOT FOUND THEN RAISE EXCEPTION 'Testing window, verification or amount unavailable'; END IF;
  PERFORM shared_payment.approve_pilot(project,request,payee,principal,fingerprint,requester,reviewer,hours);
  UPDATE shared_payment.payout_pilots a SET testing_window=deadline,expires_at=least(a.expires_at,deadline)
    WHERE a.request_id=request AND a.project_id=project AND a.payout_id IS NULL AND a.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Approval unavailable'; END IF;
END $$;
REVOKE ALL ON FUNCTION shared_payment.approve_hold_exception(text,text,text,bigint,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shared_payment.approve_hold_exception(text,text,text,bigint,text,text,text,integer) TO payments_runtime;

CREATE FUNCTION shared_payment.check_destination_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS(SELECT FROM shared_payment.project_payout_settings s WHERE s.project_id=NEW.project_id
    AND s.environment='live' AND s.testing_until>clock_timestamp() AND NEW.gross>s.testing_max FOR SHARE)
    THEN RAISE EXCEPTION 'Over live testing limit'; END IF;
  IF NEW.testing_window IS NOT NULL THEN
    IF NOT EXISTS(SELECT FROM shared_payment.project_payout_settings s WHERE s.project_id=NEW.project_id
      AND s.environment='live' AND s.testing_until=NEW.testing_window AND s.testing_until>clock_timestamp()
      AND NEW.gross BETWEEN 10000 AND s.testing_max FOR SHARE) THEN RAISE EXCEPTION 'Testing window closed'; END IF;
  ELSIF EXISTS(SELECT FROM shared_payment.payees p WHERE p.environment='live' AND p.project_id=NEW.project_id
    AND p.id=NEW.payee_id AND p.destination_hold_until>clock_timestamp()) THEN RAISE EXCEPTION 'Destination on hold';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_destination_hold BEFORE UPDATE OF payout_id ON shared_payment.payout_pilots
  FOR EACH ROW WHEN (NEW.payout_id IS NOT NULL) EXECUTE FUNCTION shared_payment.check_destination_hold();
COMMIT;
