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
  size?: () => number;
}

export interface CircuitBreaker {
  exec: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function createSharedServiceApp(options: SharedServiceAppOptions): SharedServiceApp;
export function createSuccessResponse(data: unknown, status?: number): IdempotencyResponse;
export function createFailureResponse(status: number, code: string, message: string, details?: unknown): IdempotencyResponse;
export function createMemoryIdempotencyStore(options?: { now?: () => number }): IdempotencyStore;
export function createScopedIdempotencyKey(options: ScopedIdempotencyKeyOptions): string | null;
export function createMemoryRateLimitStore(options?: { now?: () => number; maxKeys?: number }): RateLimitStore & { size(): number };
export function recipientRateLimitKey(
  namespace: string,
  caller: Pick<SharedServiceCaller, 'projectId' | 'environment'>,
  recipient: unknown,
): string;
export interface SharedStoreOptions {
  databaseUrl?: string;
  schema: string;
  pool?: import('pg').Pool;
}
export function createSharedIdempotencyStore(options: SharedStoreOptions): IdempotencyStore;
export function createSharedRateLimitStore(options: SharedStoreOptions): RateLimitStore;
export type SmsSendResult = { providerMessageId: string; status: 'queued' | 'sent' | 'delivered' | 'failed' };
export interface SmsSender {
  readonly provider: string;
  readonly defaultSenderId?: string;
  hasPlatformSender(): boolean;
  configured(senderId?: string): boolean;
  send(input: { to: string; message: string; senderId?: string; statusCallback?: string }): Promise<SmsSendResult>;
}
export interface EmailSender {
  readonly provider: string;
  configured(): boolean;
  send(input: { to: string[]; from: string; subject: string; text?: string; html?: string; replyTo?: string }): Promise<{ providerMessageId: string }>;
}
export class MessagingProviderError extends Error {
  readonly kind: 'not_configured' | 'rejected' | 'unreachable';
  readonly provider: string;
  readonly detail: string;
  readonly statusCode: 502 | 503;
  constructor(kind: 'not_configured' | 'rejected' | 'unreachable', provider: string, detail: string);
}
export function messagingOutcome(error: unknown): 'not_sent' | 'unknown';
export function logMessagingProviderError(type: string, error: unknown): void;
export function createSmsSender(env?: NodeJS.ProcessEnv): SmsSender;
export function createEmailSender(env?: NodeJS.ProcessEnv): EmailSender;
export function formatSender(address: string, name?: string): string;
export function mintId(prefix: string): string;
export function mintedIdPattern(prefixes: string[]): RegExp;
export function createMemoryCacheStore(options?: { now?: () => number; maxEntries?: number }): CacheStore & { size(): number };
export function createCircuitBreaker(options: { provider: string; failureThreshold?: number; resetAfterMs?: number }): CircuitBreaker;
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

export function postgresSsl(env?: Record<string, string | undefined>): { rejectUnauthorized: boolean; ca?: string } | undefined;
export function createPostgresPool(options?: Omit<import('pg').PoolConfig, 'ssl'> & {
  name?: string;
  env?: Record<string, string | undefined>;
}): import('pg').Pool;

export function tokenMatches(candidate: string | undefined, expected: string | undefined): boolean;
export interface AdminTokenOptions {
  header: string;
  expectedToken: string | undefined;
  label?: string;
}
export function requireAdminToken(req: Request, res: Response, options: AdminTokenOptions): boolean;
export function createAdminTokenGate(options: AdminTokenOptions): (req: Request, res: Response, next: () => void) => void;

export function idempotencyKeyFor(
  req: Request,
  caller: SharedServiceCaller,
  options: { namespace: string; route: string },
): { ok: true; key: string } | { ok: false; response: IdempotencyResponse };
export type IdempotentWriteFailure = { performed: false | 'unknown'; response: IdempotencyResponse };
export interface IdempotentWriteOptions {
  store: IdempotencyStore;
  key: string;
  body: unknown;
  ttlMs?: number;
  outcome: string;
  limit?: () => Promise<IdempotencyResponse | undefined>;
  execute: () => Promise<IdempotencyResponse>;
  classifyError: (error: unknown) => IdempotentWriteFailure;
}
export function runIdempotentWrite(options: IdempotentWriteOptions): Promise<{ response: IdempotencyResponse; replayed?: boolean }>;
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
export function createDeliveryEventsHandler<Status extends string>(options: {
  expectedToken: string | undefined;
  statuses: readonly Status[];
  defaultProvider: string;
  apply: (event: DeliveryEventInput<Status>) => Promise<{ duplicate: boolean }>;
  label: string;
  production?: boolean;
}): (req: Request, res: Response) => Promise<unknown>;
export function recordProviderMetric(metric: { serviceId: string; provider: string; operation: string; status: string; latencyMs: number }): void;

export interface SharedServiceCaller {
  tribeId: string;
  projectId: string;
  serviceId: string;
  environment: 'test' | 'live';
  model: 'application' | 'local';
  organizationId?: string;
  environmentId?: string;
  applicationId?: string;
  action?: string;
  requestId?: string;
  suppressDelivery?: boolean;
  projectName?: string;
}

export class SharedServiceCallerError extends Error {}

export function requireSharedServiceCaller(
  req: Request,
  res: Response,
  options?: { production?: boolean; runtimeAudience?: string; contextKeys?: Map<string, unknown>; now?: number },
): SharedServiceCaller | null;

export const RUNTIME_CONTEXT_HEADER: 'X-APICenter-Context';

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

export function readRuntimeApplicationContext(
  req: { get(name: string): string | undefined },
  options?: { runtimeAudience?: string; contextKeys?: Map<string, unknown>; now?: number },
): RuntimeContextClaims | undefined;

export function callerIdempotencyScope(
  caller: SharedServiceCaller,
): { sourceServiceId?: string; tribeId?: string; environment?: string };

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
  ownerGroupId: string;
  ownerProjectId: string;
  suppressDelivery: boolean;
  projectName?: string;
}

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
