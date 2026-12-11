import { Express, Request, Response } from 'express';

export interface SharedServiceAppOptions {
  serviceId: string;
  health?: Record<string, unknown>;
  jsonOptions?: Record<string, unknown>;
}

export interface SharedServiceApp {
  app: Express;
  ok: (res: Response, data?: unknown, statusCode?: number) => void;
  fail: (res: Response, statusCode: number, code: string, message: string, details?: unknown) => void;
}

export interface IdempotencyStore {
  claim: (key: string, body: unknown, options?: { leaseMs?: number }) => Promise<IdempotencyClaim>;
  complete: (key: string, body: unknown, response: IdempotencyResponse, options?: { ttlMs?: number }) => Promise<void>;
  markUnknown: (key: string, body: unknown) => Promise<void>;
  release: (key: string, body: unknown) => Promise<void>;
}

export type IdempotencyResponse = { status: number; body: unknown };
export type IdempotencyClaim =
  | { status: 'claimed' | 'in_progress' | 'unknown' | 'payload_mismatch' }
  | { status: 'replay'; response: IdempotencyResponse };

export interface ScopedIdempotencyKeyOptions {
  namespace: string;
  route: string;
  clientKey?: string;
  sourceServiceId?: string;
  tribeId?: string;
  environment?: string;
}

export interface RateLimitStore {
  consume: (key: string, options: { limit: number; windowMs: number }) => Promise<{ allowed: boolean; resetAt: number }>;
}

export interface CacheStore {
  get: (key: string) => Promise<any>;
  set: (key: string, value: any, options?: { ttlMs?: number }) => Promise<void>;
  delete?: (key: string) => Promise<void>;
  /** Entries held now (memory stores only). */
  size?: () => number;
}

export interface CircuitBreaker {
  exec: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function createSharedServiceApp(options: SharedServiceAppOptions): SharedServiceApp;
/** Create the exact success envelope used by the shared-service response helper. */
export function createSuccessResponse(data: unknown, status?: number): IdempotencyResponse;
/** Create the exact error envelope used by the shared-service response helper. */
export function createFailureResponse(status: number, code: string, message: string, details?: unknown): IdempotencyResponse;
/** Create an in-memory idempotency store for local development and tests. */
export function createMemoryIdempotencyStore(options?: { now?: () => number }): IdempotencyStore;
/** Hash an idempotency key together with its trusted consumer and operation scope. */
export function createScopedIdempotencyKey(options: ScopedIdempotencyKeyOptions): string | null;
/** An in-process fixed-window limiter holding at most `maxKeys` buckets (10,000 by default), least recently used dropped first. */
export function createMemoryRateLimitStore(options?: { now?: () => number; maxKeys?: number }): RateLimitStore & { size(): number };
/** A per-recipient rate-limit key, normalised and scoped to the caller's project and environment. */
export function recipientRateLimitKey(
  namespace: string,
  caller: Pick<SharedServiceCaller, 'projectId' | 'environment'>,
  recipient: unknown,
): string;
/** Where a runtime keeps shared state: its database and its own `shared_*` schema. */
export interface SharedStoreOptions {
  databaseUrl?: string;
  schema: string;
  /** The runtime's own pool. When given, the store uses it instead of opening one for `databaseUrl`. */
  pool?: import('pg').Pool;
}
/** Idempotency claims in `<schema>.idempotency_keys`; production requires a database URL. */
export function createSharedIdempotencyStore(options: SharedStoreOptions): IdempotencyStore;
/** Fixed-window limits in `<schema>.rate_limit_windows`; production requires a database URL. */
export function createSharedRateLimitStore(options: SharedStoreOptions): RateLimitStore;
export type SmsSendResult = { providerMessageId: string; status: 'queued' | 'sent' | 'delivered' | 'failed' };
/** Sends SMS through the provider SMS_PROVIDER selects (twilio by default, or mock). */
export interface SmsSender {
  readonly provider: string;
  /** The platform's sender ID, used when a project has none pinned. */
  readonly defaultSenderId?: string;
  /** Whether the platform has a sender of its own (for example a sender number or messaging service). */
  hasPlatformSender(): boolean;
  /** Whether it can send now, with `senderId` when the platform has no sender of its own. */
  configured(senderId?: string): boolean;
  send(input: { to: string; message: string; senderId?: string; statusCallback?: string }): Promise<SmsSendResult>;
}
/** Sends email through the provider EMAIL_PROVIDER selects (resend by default, or mock). `from` is a formatted From value. */
export interface EmailSender {
  readonly provider: string;
  configured(): boolean;
  send(input: { to: string[]; from: string; subject: string; text?: string; html?: string; replyTo?: string }): Promise<{ providerMessageId: string }>;
}
/**
 * A provider send failed. `message` is safe to return; `detail` is the provider's own answer, for logs only.
 * `not_configured`: nothing was sent (503). `rejected`: the provider refused it (502). `unreachable`: outcome unknown (502).
 */
export class MessagingProviderError extends Error {
  readonly kind: 'not_configured' | 'rejected' | 'unreachable';
  readonly provider: string;
  readonly detail: string;
  readonly statusCode: 502 | 503;
  constructor(kind: 'not_configured' | 'rejected' | 'unreachable', provider: string, detail: string);
}
/** `not_sent` when the provider refused the message or is not configured; `unknown` for any other failure. */
export function messagingOutcome(error: unknown): 'not_sent' | 'unknown';
/** Logs a MessagingProviderError's provider detail under `type`; other errors are ignored. */
export function logMessagingProviderError(type: string, error: unknown): void;
export function createSmsSender(env?: NodeJS.ProcessEnv): SmsSender;
export function createEmailSender(env?: NodeJS.ProcessEnv): EmailSender;
/** `"Name" <address>` for a From header, or the bare address when no usable name is given. */
export function formatSender(address: string, name?: string): string;
/** `${prefix}_` + 26 lowercase Crockford base32 characters (ADR-0010). */
export function mintId(prefix: string): string;
/** Matches IDs minted with one of `prefixes`. */
export function mintedIdPattern(prefixes: string[]): RegExp;
/** An in-process TTL cache holding at most `maxEntries` entries (10,000 by default), least recently used dropped first. */
export function createMemoryCacheStore(options?: { now?: () => number; maxEntries?: number }): CacheStore & { size(): number };
export function createCircuitBreaker(options: { provider: string; failureThreshold?: number; resetAfterMs?: number }): CircuitBreaker;
/**
 * Rejects with PROVIDER_TIMEOUT after `timeoutMs`. Pass `(signal) => promise` and give `signal` to fetch so the
 * timeout aborts the request; a bare promise still works but keeps running after the timeout.
 */
export function withProviderTimeout<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  options: { timeoutMs: number; provider: string; operation: string },
): Promise<T>;
export class ProviderGuardError extends Error {
  readonly code: string;
  readonly provider: string;
  readonly operation: string;
  readonly statusCode: number;
  readonly details?: unknown;
}

/** Production TLS for Postgres: verified by default; DATABASE_SSL_CA adds a CA, DATABASE_SSL_REJECT_UNAUTHORIZED=false opts out. */
export function postgresSsl(env?: Record<string, string | undefined>): { rejectUnauthorized: boolean; ca?: string } | undefined;
/**
 * A pool with production TLS and an `error` listener that logs idle-client failures. Every other pg pool
 * option (size, timeouts) passes through; `ssl` is always derived from the environment.
 */
export function createPostgresPool(options?: Omit<import('pg').PoolConfig, 'ssl'> & {
  /** Names the pool in error logs. */
  name?: string;
  env?: Record<string, string | undefined>;
}): import('pg').Pool;

/** Constant-time comparison of a presented token with the expected one. An unset expected token matches nothing. */
export function tokenMatches(candidate: string | undefined, expected: string | undefined): boolean;
export interface AdminTokenOptions {
  /** The request header that carries the token. */
  header: string;
  expectedToken: string | undefined;
  /** Names the runtime in the 401 message, for example `Email`. */
  label?: string;
}
/** False after answering 401 `{ error: 'UNAUTHORIZED', message }` when the admin token does not match. */
export function requireAdminToken(req: Request, res: Response, options: AdminTokenOptions): boolean;
export function createAdminTokenGate(options: AdminTokenOptions): (req: Request, res: Response, next: () => void) => void;

/** The scoped storage key for the request's Idempotency-Key, or the 400/403 response to send. */
export function idempotencyKeyFor(
  req: Request,
  caller: SharedServiceCaller,
  options: { namespace: string; route: string },
): { ok: true; key: string } | { ok: false; response: IdempotencyResponse };
/** How a thrown write error is settled: released when nothing happened, recorded as unknown otherwise. */
export type IdempotentWriteFailure = { performed: false | 'unknown'; response: IdempotencyResponse };
export interface IdempotentWriteOptions {
  store: IdempotencyStore;
  key: string;
  body: unknown;
  ttlMs?: number;
  /** Names the work in messages, for example `OTP delivery`. */
  outcome: string;
  /** Applies rate limits after the claim; returns a response to refuse the request. */
  limit?: () => Promise<IdempotencyResponse | undefined>;
  execute: () => Promise<IdempotencyResponse>;
  classifyError: (error: unknown) => IdempotentWriteFailure;
}
/** Claim, limit, execute, then store the response; failures release the claim or record an unknown outcome. */
export function runIdempotentWrite(options: IdempotentWriteOptions): Promise<{ response: IdempotencyResponse; replayed?: boolean }>;
/** Sends a runIdempotentWrite result, with `x-idempotency-replayed: true` on a replay. */
export function sendIdempotentResult(res: Response, result: { response: IdempotencyResponse; replayed?: boolean }): void;

export const DELIVERY_EVENTS_TOKEN_HEADER: 'X-APICenter-Internal-Token';
export const DELIVERY_EVENTS_TOKEN_ENV: 'APICENTER_DELIVERY_EVENTS_TOKEN';
export interface DeliveryEventInput<Status extends string> {
  providerEventId: string;
  provider: string;
  providerMessageId: string;
  status: Status;
  payload: unknown;
}
/** POST /delivery-events: requires the internal delivery token, validates the event, then applies it. */
export function createDeliveryEventsHandler<Status extends string>(options: {
  expectedToken: string | undefined;
  statuses: readonly Status[];
  defaultProvider: string;
  apply: (event: DeliveryEventInput<Status>) => Promise<{ duplicate: boolean }>;
  /** `Email` or `SMS`: names the runtime in messages and the pending code. */
  label: string;
  production?: boolean;
}): (req: Request, res: Response) => Promise<unknown>;
export function recordProviderMetric(metric: { serviceId: string; provider: string; operation: string; status: string; latencyMs: number }): void;

export interface SharedServiceCaller {
  /** The organization that owns the caller's records. */
  tribeId: string;
  projectId: string;
  /** The application ID. */
  serviceId: string;
  environment: 'test' | 'live';
  /** `application` for a gateway-signed call; `local` for a direct call outside production. */
  model: 'application' | 'local';
  organizationId?: string;
  environmentId?: string;
  applicationId?: string;
  action?: string;
  requestId?: string;
  /** Set by the gateway for a test send to an unregistered recipient: record it, deliver nothing. */
  suppressDelivery?: boolean;
  /** The project's display name, from the signed context. Absent for local callers and older gateways. */
  projectName?: string;
}

export class SharedServiceCallerError extends Error {}

/** The verified caller, or null after answering 403 CALLER_CONTEXT_REQUIRED. */
export function requireSharedServiceCaller(
  req: Request,
  res: Response,
  options?: { production?: boolean; runtimeAudience?: string; contextKeys?: Map<string, unknown>; now?: number },
): SharedServiceCaller | null;

export const RUNTIME_CONTEXT_HEADER: 'X-APICenter-Context';

/**
 * Reads the gateway-authenticated caller from the signed `X-APICenter-Context`, verified against
 * `runtimeAudience`. Production requires it; outside production a call without one is `local`.
 */
export function readSharedServiceCaller(
  req: { get(name: string): string | undefined },
  options?: {
    production?: boolean;
    runtimeAudience?: string;
    contextKeys?: Map<string, unknown>;
    now?: number;
  },
): SharedServiceCaller;

export class RuntimeContextError extends Error {}

/** The verified application context, or undefined when none was sent. An invalid one throws. */
export function readRuntimeApplicationContext(
  req: { get(name: string): string | undefined },
  options?: { runtimeAudience?: string; contextKeys?: Map<string, unknown>; now?: number },
): RuntimeContextClaims | undefined;

/** Identity fields for createScopedIdempotencyKey, from the caller. */
export function callerIdempotencyScope(
  caller: SharedServiceCaller,
): { sourceServiceId?: string; tribeId?: string; environment?: string };

/** Express middleware: a present signed context must verify for this runtime or the request gets 403. */
export function createRuntimeContextGate(
  runtimeAudience: string,
  options?: { production?: boolean },
): (req: any, res: any, next: () => void) => void;

export interface RuntimeContextClaims {
  requestId: string;
  organizationId: string;
  projectId: string;
  environmentId: string;
  environmentKind: 'test' | 'live';
  applicationId: string;
  action: string;
  /** The owner group records are scoped to (organization ID unless the project was migrated). */
  ownerGroupId: string;
  ownerProjectId: string;
  /** A test send whose recipient the project has not registered: record it and deliver nothing. */
  suppressDelivery: boolean;
  /** The project's display name (one line, at most 80 characters), when the gateway sent it. */
  projectName?: string;
}

/** Parses an Ed25519 public JWK array (APICENTER_RUNTIME_CONTEXT_PUBLIC_KEYS by default). */
export function loadRuntimeContextKeys(raw?: string): Map<string, unknown>;

export function verifyRuntimeContext(
  token: string,
  options: {
    audience: string;
    keys: Map<string, unknown>;
    now?: number;
    maxLifetimeSeconds?: number;
    clockSkewSeconds?: number;
  },
): RuntimeContextClaims;

/** True when both callers share a project and environment. Any service in that project can read the records. */
export function sameProject(left: SharedServiceCaller, right: SharedServiceCaller): boolean;
export function ok(res: Response, data?: unknown, statusCode?: number): void;
export function fail(res: Response, statusCode: number, code: string, message: string, details?: unknown): void;
export const DEFAULT_SMS_PREFIXES: readonly string[];
export function destinationAllowed(phone: string, prefixes: readonly string[]): boolean;
export function smsDailyLimitDefault(env?: Record<string, string | undefined>): number;
export interface SmsDeliverySettings {
  dailyLimit?: number | null;
  allowedPrefixes?: string[] | null;
}
export function parseSmsDeliverySettings(input: Record<string, unknown>): SmsDeliverySettings | null;
export function reserveDailySmsSend(
  pool: Pick<import('pg').Pool, 'query'> | undefined,
  runtime: 'sms' | 'otp',
  owner: Pick<SharedServiceCaller, 'projectId' | 'environment'>,
  limit: number,
  now?: Date,
): Promise<boolean>;
export class SmsDeliveryPolicyError extends Error {
  readonly code: 'DAILY_LIMIT_REACHED' | 'SMS_DESTINATION_NOT_ALLOWED';
  readonly statusCode: 429 | 403;
  constructor(code: 'DAILY_LIMIT_REACHED' | 'SMS_DESTINATION_NOT_ALLOWED');
}
