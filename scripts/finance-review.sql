\set ON_ERROR_STOP on
SELECT i.id, i.environment, i.merchant_account_id, i.source_id, i.kind, i.amount, i.currency,
       i.effective_at, i.evidence, i.requested_by, c.code, r.resource_id,
       CASE WHEN r.resource_id IS NULL THEN 'unmatched'
            WHEN c.code IS NULL THEN 'unknown project'
            WHEN r.status NOT IN ('paid','refunded','partially_refunded') OR r.status IS NULL THEN 'check payment status'
            WHEN i.effective_at>now() THEN 'future entry'
            WHEN i.requested_by=session_user THEN 'requires another reviewer'
            ELSE 'review evidence' END AS review
FROM shared_payment.finance_imports i
LEFT JOIN shared_payment.resource_owners r ON r.environment=i.environment
  AND r.merchant_account_id=i.merchant_account_id AND r.provider_resource_id=i.provider_payment_id
  AND r.resource_type='payment' AND r.currency=i.currency
LEFT JOIN shared_payment.project_codes c ON c.project_id=r.project_id
WHERE NOT EXISTS (SELECT FROM shared_payment.finance_entries e
  WHERE (e.environment,e.merchant_account_id,e.source_id,e.kind)=(i.environment,i.merchant_account_id,i.source_id,i.kind))
ORDER BY i.created_at,i.id;
