BEGIN;
REVOKE ALL PRIVILEGES ON shared_payment.project_code_history, shared_payment.finance_imports,
  shared_payment.project_codes, shared_payment.finance_entries, shared_payment.finance_controls
  FROM payments_runtime, PUBLIC;
GRANT SELECT ON shared_payment.project_codes, shared_payment.finance_entries,
  shared_payment.finance_controls TO payments_runtime;
COMMIT;
