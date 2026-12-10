import type { Pool } from 'pg';
import { createPostgresPool } from '@apicenter/runtime';
import { closePaymentEventPublishers, hasPaymentEventTopic, publishPaymentEvent, type OutboxEvent, type PublishFn } from './pubsubPublisher';

const CLAIM_LEASE_SECONDS = 6 * 60;
const DEFAULT_BATCH_SIZE = 50;

type Queryable = Pick<Pool, 'query'>;
type Logger = { error: (...args: unknown[]) => void; log?: (...args: unknown[]) => void };
export type ClaimedEvent = OutboxEvent & { id: string; attempts: number; maxAttempts: number; claimToken: string };
export type DrainSummary = { claimed: number; published: number; failed: number };

export function createPaymentEventPool(connectionString = process.env.SHARED_SERVICES_DATABASE_URL
  || process.env.PAYMENT_DATABASE_URL || process.env.DATABASE_URL): Pool {
  if (!connectionString) throw new Error('A payment database URL is required to drain the payment outbox');
  return createPostgresPool({ connectionString, max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000,
    statement_timeout: 15000, name: 'payment-outbox' });
}

const CLAIMED_COLUMNS = `event.id, event.environment, event.provider, event.provider_event_id AS "providerEventId",
       event.event_type AS "eventType", event.aggregate_type AS "aggregateType", event.aggregate_id AS "aggregateId",
       event.aggregate_version AS "aggregateVersion", event.payload, event.owner_tribe_id AS "ownerTribeId",
       event.consumer_service_id AS "consumerServiceId", event.reference_id AS "referenceId",
       event.project_id AS "ownerProjectId", event.created_at AS "createdAt",
       event.attempts, event.max_attempts AS "maxAttempts", event.claim_token AS "claimToken"`;

export async function claimPendingPaymentEvents(pool: Queryable, limit: number,
  environments: string[] = ['test', 'live']): Promise<ClaimedEvent[]> {
  await pool.query(
    `UPDATE shared_payment.payment_event_outbox
     SET status = 'quarantined', quarantine_reason = COALESCE(quarantine_reason, 'Claim lease expired at maximum attempts'),
         quarantined_at = COALESCE(quarantined_at, now()), quarantine_expires_at = COALESCE(quarantine_expires_at, now() + interval '30 days'),
         quarantine_attempts = quarantine_attempts + 1, claim_token = NULL, claimed_at = NULL, updated_at = now()
     WHERE attempts >= max_attempts AND status = 'processing' AND claimed_at < now() - make_interval(secs => $1)
       AND environment = ANY($2::text[])`,
    [CLAIM_LEASE_SECONDS, environments],
  );

  const result = await pool.query(
    `WITH ready AS (
       SELECT id
       FROM shared_payment.payment_event_outbox
       WHERE attempts < max_attempts
         AND environment = ANY($3::text[])
         AND ((status = 'pending' AND available_at <= now())
           OR (status = 'processing' AND claimed_at < now() - make_interval(secs => $2)))
       ORDER BY available_at, created_at
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE shared_payment.payment_event_outbox AS event
     SET status = 'processing', claim_token = gen_random_uuid(), claimed_at = now(),
         attempts = event.attempts + 1, updated_at = now()
     FROM ready
     WHERE event.id = ready.id
     RETURNING ${CLAIMED_COLUMNS}`,
    [limit, CLAIM_LEASE_SECONDS, environments],
  );
  return result.rows;
}

/** Claims one pending event by its outbox key, if it is ready and nobody else holds it. */
export async function claimPaymentEvent(pool: Queryable, key: { environment: string; provider: string; providerEventId: string }):
  Promise<ClaimedEvent | undefined> {
  const result = await pool.query(
    `UPDATE shared_payment.payment_event_outbox AS event
     SET status = 'processing', claim_token = gen_random_uuid(), claimed_at = now(),
         attempts = event.attempts + 1, updated_at = now()
     WHERE event.id = (
       SELECT id FROM shared_payment.payment_event_outbox
        WHERE environment = $1 AND provider = $2 AND provider_event_id = $3
          AND status = 'pending' AND available_at <= now() AND attempts < max_attempts
        FOR UPDATE SKIP LOCKED)
     RETURNING ${CLAIMED_COLUMNS}`,
    [key.environment, key.provider, key.providerEventId],
  );
  return result.rows[0];
}

export async function readPaymentEventOutboxStats(pool: Queryable) {
  const result = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending') AS pending,
       COUNT(*) FILTER (WHERE status = 'processing') AS processing,
       COUNT(*) FILTER (WHERE status = 'quarantined') AS quarantined,
       COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'pending'))), 0)
         AS oldest_pending_seconds
     FROM shared_payment.payment_event_outbox
     WHERE status IN ('pending', 'processing', 'quarantined')`,
  );
  const row = result.rows[0] || {};
  return {
    pending: Number(row.pending || 0),
    processing: Number(row.processing || 0),
    quarantined: Number(row.quarantined || 0),
    oldestPendingSeconds: Math.max(0, Math.floor(Number(row.oldest_pending_seconds || 0))),
  };
}

export async function markPaymentEventPublished(pool: Queryable, event: ClaimedEvent): Promise<void> {
  const result = await pool.query(
    `UPDATE shared_payment.payment_event_outbox
     SET status = 'published', published_at = now(), claim_token = NULL, claimed_at = NULL,
         last_error = NULL, updated_at = now()
     WHERE id = $1 AND claim_token = $2 AND status = 'processing'`,
    [event.id, event.claimToken],
  );
  if (result.rowCount !== 1) throw new Error('Payment event claim was lost before publish acknowledgement');
}

export async function markPaymentEventFailed(pool: Queryable, event: ClaimedEvent, error: unknown): Promise<void> {
  const message = String(error instanceof Error ? error.message : error).slice(0, 2000);
  const delaySeconds = Math.min(300, 2 ** Math.min(Number(event.attempts) || 1, 8));
  const result = await pool.query(
    `UPDATE shared_payment.payment_event_outbox
     SET status = CASE WHEN attempts >= max_attempts THEN 'quarantined' ELSE 'pending' END,
         available_at = CASE WHEN attempts >= max_attempts THEN available_at ELSE now() + ($3 * interval '1 second') END,
         last_error = $4,
         quarantine_reason = CASE WHEN attempts >= max_attempts THEN $4 ELSE quarantine_reason END,
         quarantine_attempts = CASE WHEN attempts >= max_attempts THEN quarantine_attempts + 1 ELSE quarantine_attempts END,
         quarantined_at = CASE WHEN attempts >= max_attempts THEN now() ELSE quarantined_at END,
         quarantine_expires_at = CASE WHEN attempts >= max_attempts THEN now() + interval '30 days' ELSE quarantine_expires_at END,
         claim_token = NULL, claimed_at = NULL, updated_at = now()
     WHERE id = $1 AND claim_token = $2 AND status = 'processing'`,
    [event.id, event.claimToken, delaySeconds, message],
  );
  if (result.rowCount !== 1) throw new Error('Payment event claim was lost before failure acknowledgement');
}

/** Publishes claimed events one by one, acknowledging each. */
async function publishClaimed(pool: Queryable, events: ClaimedEvent[], publish: PublishFn, logger: Logger) {
  let published = 0;
  let failed = 0;
  for (const event of events) {
    try {
      const result = await publish(event);
      if (result?.disabled || !result?.messageId) throw new Error('Pub/Sub publish did not return a message ID');
      await markPaymentEventPublished(pool, event);
      published += 1;
    } catch (error) {
      failed += 1;
      try {
        await markPaymentEventFailed(pool, event, error);
      } catch (ackError) {
        logger.error('[apicenter-payments] Unable to record payment event failure:', ackError);
      }
      logger.error(`[apicenter-payments] Pub/Sub publish failed for ${event.providerEventId}:`, error);
    }
  }
  return { published, failed };
}

/**
 * Claim and publish one bounded batch. A provided pool is reused and left open. `stats` reads the
 * queue counters for the metric log line; it scans the open part of the outbox, so only the scheduled
 * job asks for it.
 */
export async function drainPaymentEventOutbox({ limit = DEFAULT_BATCH_SIZE, logger = console as Logger, pool: providedPool,
  publish = publishPaymentEvent, environment, stats = true }: {
  limit?: number;
  logger?: Logger;
  pool?: Pool;
  environment?: 'test' | 'live';
  publish?: PublishFn;
  stats?: boolean;
} = {}): Promise<DrainSummary> {
  const environments = (environment ? [environment] : ['test', 'live'])
    .filter((name) => publish !== publishPaymentEvent || hasPaymentEventTopic(name));
  if (!environments.length) return { claimed: 0, published: 0, failed: 0 };
  const batchSize = Math.max(1, Math.min(100, Math.floor(Number(limit) || DEFAULT_BATCH_SIZE)));
  const pool = providedPool || createPaymentEventPool();
  const ownsPool = !providedPool;
  try {
    const events = await claimPendingPaymentEvents(pool, batchSize, environments);
    const { published, failed } = await publishClaimed(pool, events, publish, logger);
    if (stats && typeof logger.log === 'function') {
      try {
        const queue = await readPaymentEventOutboxStats(pool);
        logger.log(JSON.stringify({
          type: 'apicenter_payment_outbox_metric',
          claimed: events.length,
          published,
          failed,
          ...queue,
        }));
      } catch (error) {
        logger.error('[apicenter-payments] Unable to collect payment outbox metrics:', error);
      }
    }
    return { claimed: events.length, published, failed };
  } finally {
    if (ownsPool) await pool.end();
    if (ownsPool) await closePaymentEventPublishers();
  }
}

/**
 * Publishes the one event a request just queued, identified by its outbox key. It never claims other
 * rows and never reads queue statistics; anything it cannot publish stays for the scheduled job.
 */
export async function publishPaymentEventByKey({ pool, key, publish = publishPaymentEvent, logger = console as Logger }: {
  pool: Pool;
  key: { environment: 'test' | 'live'; provider: string; providerEventId: string };
  publish?: PublishFn;
  logger?: Logger;
}): Promise<DrainSummary> {
  if (publish === publishPaymentEvent && !hasPaymentEventTopic(key.environment)) return { claimed: 0, published: 0, failed: 0 };
  const event = await claimPaymentEvent(pool, key);
  if (!event) return { claimed: 0, published: 0, failed: 0 };
  const { published, failed } = await publishClaimed(pool, [event], publish, logger);
  return { claimed: 1, published, failed };
}

async function main() {
  const limit = Number(process.env.APICENTER_PAYMENT_OUTBOX_BATCH_SIZE || DEFAULT_BATCH_SIZE);
  const summary = await drainPaymentEventOutbox({ limit });
  console.log(JSON.stringify({ service: 'apicenter-payment-event-dispatcher', ...summary }));
  if (summary.failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error('[apicenter-payments] payment event worker failed:', error);
    await closePaymentEventPublishers().catch(() => undefined);
    process.exitCode = 1;
  });
}
