UPDATE shared_payment.payees
   SET destination = jsonb_set(destination, '{type}', '"wallet"')
 WHERE destination->>'type' = 'provider_wallet';

UPDATE shared_payment.payouts
   SET destination = jsonb_set(destination, '{type}', '"wallet"')
 WHERE destination->>'type' = 'provider_wallet';

UPDATE shared_payment.resource_owners
   SET snapshot = snapshot #- '{lastPaymentError,deprecatedProviderCode}'
 WHERE snapshot->'lastPaymentError' ? 'deprecatedProviderCode';
