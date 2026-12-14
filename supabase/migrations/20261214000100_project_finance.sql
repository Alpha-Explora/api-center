BEGIN;
CREATE TABLE shared_payment.project_codes (
  project_id text PRIMARY KEY,
  code text UNIQUE NOT NULL CHECK (code ~ '^[A-Z0-9]{3,16}$')
);
CREATE TABLE shared_payment.project_code_history (
  project_id text NOT NULL,
  previous_code text PRIMARY KEY,
  changed_by text NOT NULL DEFAULT session_user,
  changed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE shared_payment.project_code_history ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION shared_payment.register_project(p_id text, p_slug text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  base text := left(regexp_replace(upper(p_slug), '[^A-Z0-9]', '', 'g'),16);
  candidate text;
  attempt integer := 0;
BEGIN
  IF length(base)<3 THEN base := 'PRJ'||base; END IF;
  candidate := base;
  LOOP
    INSERT INTO shared_payment.project_codes SELECT p_id,candidate WHERE NOT EXISTS
      (SELECT FROM shared_payment.project_code_history WHERE previous_code=candidate) ON CONFLICT DO NOTHING;
    EXIT WHEN FOUND OR EXISTS (SELECT FROM shared_payment.project_codes WHERE project_id=p_id);
    attempt := attempt+1;
    IF attempt > 50 THEN RAISE EXCEPTION 'Project code unavailable'; END IF;
    candidate := left(base,8)||upper(left(md5(p_id||':'||attempt),8));
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION shared_payment.register_project(text,text) FROM PUBLIC;
CREATE FUNCTION shared_payment.on_project_created() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM shared_payment.register_project(NEW.id, NEW.slug);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION shared_payment.on_project_created() FROM PUBLIC;
CREATE TRIGGER register_payment_project AFTER INSERT ON apic_catalog.cp_projects
  FOR EACH ROW EXECUTE FUNCTION shared_payment.on_project_created();
SELECT shared_payment.register_project(id,slug) FROM apic_catalog.cp_projects ORDER BY created_at,id;

CREATE FUNCTION shared_payment.change_unused_code(p_id text, new_code text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE previous text;
BEGIN
  LOCK TABLE shared_payment.resource_owners, shared_payment.collection_account_routes IN SHARE MODE;
  SELECT code INTO STRICT previous FROM shared_payment.project_codes WHERE project_id=p_id FOR UPDATE;
  IF EXISTS(SELECT FROM shared_payment.resource_owners WHERE project_id=p_id)
    OR EXISTS(SELECT FROM shared_payment.collection_account_routes WHERE project_id=p_id)
    OR EXISTS(SELECT FROM shared_payment.project_code_history WHERE previous_code=new_code)
    OR new_code=previous THEN RAISE EXCEPTION 'Project code locked or reserved'; END IF;
  INSERT INTO shared_payment.project_code_history(project_id,previous_code) VALUES(p_id,previous);
  UPDATE shared_payment.project_codes SET code=new_code WHERE project_id=p_id;
END $$;
REVOKE ALL ON FUNCTION shared_payment.change_unused_code(text,text) FROM PUBLIC;

CREATE TABLE shared_payment.finance_entries (
  environment text NOT NULL CHECK(environment IN ('test','live')),
  merchant_account_id text NOT NULL,
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  source_id text NOT NULL CHECK(length(source_id) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK(kind IN ('settlement','processing_fee','commission','refund','dispute','recovery','manual_payout','reserve','release')),
  resource_id text NOT NULL,
  amount bigint NOT NULL CHECK(amount>0),
  delta bigint GENERATED ALWAYS AS (CASE WHEN kind IN ('settlement','recovery','release') THEN amount ELSE -amount END) STORED,
  currency text NOT NULL DEFAULT 'PHP' CHECK(currency='PHP'),
  effective_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  evidence text NOT NULL CHECK(length(trim(evidence)) BETWEEN 1 AND 500),
  requested_by text NOT NULL,
  approved_by text NOT NULL CHECK(lower(trim(approved_by))<>lower(trim(requested_by))),
  PRIMARY KEY(environment,merchant_account_id,source_id,kind),
  FOREIGN KEY(environment,merchant_account_id) REFERENCES shared_payment.merchant_accounts(environment,id)
);
CREATE INDEX finance_project_period ON shared_payment.finance_entries(environment,project_id,effective_at);
CREATE TABLE shared_payment.finance_controls (
  environment text NOT NULL CHECK(environment IN ('test','live')),
  project_id text NOT NULL REFERENCES shared_payment.project_codes,
  merchant_account_id text NOT NULL,
  approved_until timestamptz,
  linked_required boolean NOT NULL DEFAULT false,
  PRIMARY KEY(environment,project_id,merchant_account_id),
  FOREIGN KEY(environment,merchant_account_id) REFERENCES shared_payment.merchant_accounts(environment,id)
);
CREATE UNIQUE INDEX finance_required_route ON shared_payment.finance_controls(environment,project_id) WHERE linked_required;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_codes','finance_entries','finance_controls'] LOOP
    EXECUTE format('ALTER TABLE shared_payment.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('GRANT SELECT ON shared_payment.%I TO payments_runtime',t);
    EXECUTE format('CREATE POLICY finance_read ON shared_payment.%I FOR SELECT TO payments_runtime USING(true)',t);
  END LOOP;
END $$;
CREATE TABLE shared_payment.finance_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment text NOT NULL CHECK(environment IN ('test','live')),
  merchant_account_id text NOT NULL,
  provider_payment_id text NOT NULL CHECK(length(trim(provider_payment_id)) BETWEEN 1 AND 200),
  source_id text NOT NULL CHECK(length(trim(source_id)) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK(kind IN ('settlement','processing_fee','commission','refund','dispute','recovery','manual_payout','reserve','release')),
  amount bigint NOT NULL CHECK(amount>0),
  currency text NOT NULL CHECK(currency='PHP'),
  effective_at timestamptz NOT NULL,
  evidence text NOT NULL CHECK(length(trim(evidence)) BETWEEN 1 AND 500),
  requested_by text NOT NULL DEFAULT session_user,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(environment,merchant_account_id,source_id,kind),
  FOREIGN KEY(environment,merchant_account_id) REFERENCES shared_payment.merchant_accounts(environment,id)
);
ALTER TABLE shared_payment.finance_imports ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION shared_payment.approve_finance_import(import_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  item shared_payment.finance_imports%ROWTYPE;
  payment shared_payment.resource_owners%ROWTYPE;
  settled numeric;
  held numeric;
  lost numeric;
BEGIN
  SELECT * INTO STRICT item FROM shared_payment.finance_imports WHERE id=import_id FOR UPDATE;
  IF item.requested_by=session_user OR item.effective_at>now() THEN
    RAISE EXCEPTION 'Independent approval and an effective entry required';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||item.merchant_account_id,0));
  SELECT * INTO STRICT payment FROM shared_payment.resource_owners
    WHERE environment=item.environment AND merchant_account_id=item.merchant_account_id
      AND resource_type='payment' AND provider_resource_id=item.provider_payment_id
      AND currency=item.currency AND amount_minor>0 AND status IN ('paid','refunded','partially_refunded')
    FOR SHARE;
  SELECT coalesce(sum(delta) FILTER(WHERE kind='settlement'),0),
    coalesce(-sum(delta) FILTER(WHERE kind IN ('reserve','release')),0),
    coalesce(-sum(delta) FILTER(WHERE kind IN ('refund','dispute','recovery')),0)
    INTO settled,held,lost FROM shared_payment.finance_entries
    WHERE environment=item.environment AND merchant_account_id=item.merchant_account_id
      AND project_id=payment.project_id AND resource_id=payment.resource_id;
  IF (item.kind='settlement' AND settled+item.amount>payment.amount_minor)
    OR (item.kind='release' AND item.amount>held)
    OR (item.kind='recovery' AND item.amount>lost) THEN
    RAISE EXCEPTION 'Entry exceeds verified amount';
  END IF;
  INSERT INTO shared_payment.finance_entries(environment,merchant_account_id,project_id,source_id,
    kind,resource_id,amount,effective_at,evidence,requested_by,approved_by)
  VALUES(item.environment,item.merchant_account_id,payment.project_id,item.source_id,item.kind,
    payment.resource_id,item.amount,item.effective_at,item.evidence,item.requested_by,session_user);
END $$;
REVOKE ALL ON FUNCTION shared_payment.approve_finance_import(uuid) FROM PUBLIC;
COMMIT;
