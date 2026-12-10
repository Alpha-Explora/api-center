#!/usr/bin/env node
const { Client } = require('pg');

const MANAGED_TABLES = [
  { schema: 'apic_runtime', table: 'verification_runs', column: 'created_at' },
  { schema: 'apic_runtime', table: 'request_diagnostics', column: 'created_at' },
  { schema: 'apic_runtime', table: 'verification_reports', column: 'created_at' },
  { schema: 'apic_audit', table: 'audit_events', column: 'created_at' },
  { schema: 'apic_runtime', table: 'quota_evaluations', column: 'created_at' },
  { schema: 'apic_runtime', table: 'usage_rollups', column: 'window_end' },
  { schema: 'apic_runtime', table: 'pipeline_feedback_actions', column: 'created_at' },
  { schema: 'shared_email', table: 'email_delivery_events', column: 'received_at' },
  { schema: 'shared_sms', table: 'sms_delivery_events', column: 'received_at' },
  { schema: 'shared_webhooks', table: 'webhook_deliveries', column: 'attempted_at' },
  ...['shared_email', 'shared_sms', 'shared_otp'].flatMap((schema) => [
    { schema, table: 'idempotency_keys', column: 'expires_at' },
    { schema, table: 'rate_limit_windows', column: 'reset_at' },
  ]),
  { schema: 'apic_identity', table: 'refresh_tokens', column: 'expires_at' },
  { schema: 'apic_governance', table: 'payment_idempotency_keys', column: 'expires_at' },
  { schema: 'shared_payment', table: 'collection_account_routes', column: 'created_at' },
  { schema: 'shared_payment', table: 'payment_id_replacements', column: 'replaced_at' },
  { schema: 'shared_payment', table: 'payment_event_outbox', column: 'published_at' },
  { schema: 'apic_catalog', table: 'cp_usage_records', column: 'created_at' },
  { schema: 'apic_catalog', table: 'cp_quota_counters', column: 'window_start' },
  { schema: 'apic_catalog', table: 'cp_credential_operations', column: 'created_at' },
];

function parseRetentionDays(comment) {
  const match = /(?:^|[;\s])retention=(\d+)d(?=$|[;\s])/.exec(comment || '');
  const days = match ? Number(match[1]) : 0;
  return days > 0 ? days : null;
}

async function purgeExpiredHistory(client, { batchSize = 5000, maxBatches = 1000, dryRun = false } = {}) {
  const results = [];
  for (const { schema, table, column } of MANAGED_TABLES) {
    const qualified = schema + '.' + table;
    const exists = await client.query('select to_regclass($1) is not null as present', [qualified]);
    if (!exists.rows[0].present) {
      results.push({ table: qualified, absent: true });
      continue;
    }
    const comment = await client.query("select obj_description(to_regclass($1), 'pg_class') as comment", [qualified]);
    const retentionDays = parseRetentionDays(comment.rows[0] && comment.rows[0].comment);
    if (!retentionDays) {
      results.push({ table: qualified, skipped: 'no retention policy in the table comment' });
      continue;
    }

    if (dryRun) {
      const eligible = await client.query(
        'select count(*)::int as eligible from ' + qualified + ' where ' + column + ' < now() - make_interval(days => $1)',
        [retentionDays],
      );
      results.push({ table: qualified, retentionDays, eligible: eligible.rows[0].eligible });
      continue;
    }

    let deleted = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const result = await client.query(
        'delete from ' + qualified + ' where ctid = any (array(select ctid from ' + qualified
          + ' where ' + column + ' < now() - make_interval(days => $1) order by ' + column + ' limit $2))',
        [retentionDays, batchSize],
      );
      deleted += result.rowCount;
      if (result.rowCount < batchSize) break;
    }
    results.push({ table: qualified, retentionDays, deleted });
  }
  return results;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const args = process.argv.slice(2);
  const sizeIndex = args.indexOf('--batch-size');
  const batchSize = sizeIndex === -1 ? 5000 : Number(args[sizeIndex + 1]);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100000) throw new Error('--batch-size must be an integer from 1 to 100000');

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const results = await purgeExpiredHistory(client, { batchSize, dryRun: args.includes('--dry-run') });
    console.log(JSON.stringify({ type: 'apicenter_history_purge', dryRun: args.includes('--dry-run'), results }));
    if (results.some((result) => result.skipped)) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

module.exports = { MANAGED_TABLES, parseRetentionDays, purgeExpiredHistory };

