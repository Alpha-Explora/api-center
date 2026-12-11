import type { Pool } from "pg";
import { createPostgresPool } from "@apicenter/runtime";
import type { DeliveryOutcome } from "./delivery";

export type RecordedOutcome = "delivered" | "rejected" | "unreachable" | "no_active_secret" | "disabled";

export interface DeliveryAttempt {
  destinationId: string;
  eventId: string;
  eventType: string | null;
  attempt: number;
  outcome: RecordedOutcome;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  attemptedAt: string;
}

export interface DeliveryLog {
  record(attempt: DeliveryAttempt): Promise<void>;
  list(destinationId: string, limit: number): Promise<DeliveryAttempt[]>;
}

export const MAX_LISTED_ATTEMPTS = 100;

const RECORDED = new Set<string>(["delivered", "rejected", "unreachable", "no_active_secret", "disabled"]);

export function attemptFor(
  destinationId: string,
  outcome: DeliveryOutcome,
  details: { attempt: number; latencyMs: number; at: Date },
): DeliveryAttempt | null {
  if (!RECORDED.has(outcome.reason) || !outcome.eventId) return null;
  return {
    destinationId,
    eventId: outcome.eventId.slice(0, 200),
    eventType: outcome.eventType?.slice(0, 200) ?? null,
    attempt: Math.max(1, Math.floor(details.attempt) || 1),
    outcome: outcome.reason as RecordedOutcome,
    statusCode: outcome.status !== undefined && outcome.status >= 100 && outcome.status <= 599 ? outcome.status : null,
    latencyMs: Math.max(0, Math.round(details.latencyMs)),
    error: "error" in outcome && outcome.error ? outcome.error.slice(0, 500) : null,
    attemptedAt: details.at.toISOString(),
  };
}

export function createMemoryDeliveryLog(): DeliveryLog & { attempts: DeliveryAttempt[] } {
  const attempts: DeliveryAttempt[] = [];
  return {
    attempts,
    async record(attempt) {
      attempts.push(attempt);
    },
    async list(destinationId, limit) {
      return attempts
        .filter((attempt) => attempt.destinationId === destinationId)
        .sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt))
        .slice(0, limit);
    },
  };
}

type Row = {
  destination_id: string;
  event_id: string;
  event_type: string | null;
  attempt: number;
  outcome: RecordedOutcome;
  status_code: number | null;
  latency_ms: number;
  error: string | null;
  attempted_at: Date;
};

export function createDeliveryLogPool(connectionString: string): Pool {
  return createPostgresPool({
    connectionString,
    name: "webhook-deliveries",
    max: 4,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

export function createPostgresDeliveryLog(connectionString: string): DeliveryLog {
  const pool = createDeliveryLogPool(connectionString);
  return {
    async record(attempt) {
      await pool.query(
        `INSERT INTO shared_webhooks.webhook_deliveries
           (destination_id, event_id, event_type, attempt, outcome, status_code, latency_ms, error, attempted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          attempt.destinationId,
          attempt.eventId,
          attempt.eventType,
          attempt.attempt,
          attempt.outcome,
          attempt.statusCode,
          attempt.latencyMs,
          attempt.error,
          attempt.attemptedAt,
        ],
      );
    },
    async list(destinationId, limit) {
      const result = await pool.query<Row>(
        `SELECT destination_id, event_id, event_type, attempt, outcome, status_code, latency_ms, error, attempted_at
         FROM shared_webhooks.webhook_deliveries
         WHERE destination_id = $1
         ORDER BY attempted_at DESC
         LIMIT $2`,
        [destinationId, limit],
      );
      return result.rows.map((row) => ({
        destinationId: row.destination_id,
        eventId: row.event_id,
        eventType: row.event_type,
        attempt: row.attempt,
        outcome: row.outcome,
        statusCode: row.status_code,
        latencyMs: row.latency_ms,
        error: row.error,
        attemptedAt: row.attempted_at.toISOString(),
      }));
    },
  };
}

export function createUnavailableDeliveryLog(): DeliveryLog {
  return {
    async record() {
    },
    async list() {
      throw new Error("Delivery history is not configured (DATABASE_URL is not set)");
    },
  };
}

export function createDeliveryLog(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): DeliveryLog {
  if (env.DATABASE_URL) return createPostgresDeliveryLog(env.DATABASE_URL);
  if (env.NODE_ENV === "production") {
    warn(JSON.stringify({ type: "apicenter_webhook_history_disabled", message: "DATABASE_URL is not set; delivering without delivery history" }));
    return createUnavailableDeliveryLog();
  }
  return createMemoryDeliveryLog();
}
