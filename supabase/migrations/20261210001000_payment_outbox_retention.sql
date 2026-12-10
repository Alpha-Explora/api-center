-- Payment outbox retention and the refund lookup index.
--
-- Published payment events were kept forever. They are now purged by the retention role 90 days after
-- they were published (scripts/purge-expired-history.cjs, dated by published_at). Pending, processing
-- and quarantined events have no published_at and are never purged. Replay attempts of a purged event
-- go with it (ON DELETE CASCADE).
--
-- A refund webhook that names only the payment finds the payment's refunds by snapshot->>'paymentId';
-- the expression index keeps that lookup from reading every refund in the environment.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS payment_outbox_published_idx ON shared_payment.payment_event_outbox (published_at)
  WHERE published_at IS NOT NULL;

COMMENT ON TABLE shared_payment.payment_event_outbox IS
  'retention=90d; purged by published_at; payment events queued with the state change they describe; unpublished rows are never purged';

GRANT USAGE ON SCHEMA shared_payment TO api_center_retention;
GRANT SELECT, DELETE ON shared_payment.payment_event_outbox TO api_center_retention;
GRANT SELECT, DELETE ON shared_payment.payment_replay_attempts TO api_center_retention;

CREATE INDEX IF NOT EXISTS payment_resource_owners_refund_payment_idx ON shared_payment.resource_owners
  (environment, (snapshot->>'paymentId')) WHERE resource_type = 'refund';

COMMIT;
