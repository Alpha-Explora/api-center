-- Drops two history tables nothing writes: usage_rollups (route families of the retired legacy model, no gateway writer)
-- and pipeline_feedback_actions (the retired data pipeline's feedback log, the last table with a 'prod' environment).
BEGIN;
SET LOCAL lock_timeout = '10s';

DROP VIEW IF EXISTS apic_runtime.live_usage_rollups;
DROP VIEW IF EXISTS apic_runtime.test_usage_rollups;
DROP TABLE IF EXISTS apic_runtime.usage_rollups;
DROP TABLE IF EXISTS apic_runtime.pipeline_feedback_actions;

COMMIT;
