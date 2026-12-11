import { Request, Response } from 'express';
import type { Pool } from 'pg';
import {
  DELIVERY_EVENTS_TOKEN_ENV,
  SmsDeliveryPolicyError,
  createDeliveryEventsHandler,
  createFailureResponse,
  createPostgresPool,
  createSharedIdempotencyStore,
  createSharedRateLimitStore,
  createSharedServiceApp,
  createSmsSender,
  createSuccessResponse,
  idempotencyKeyFor,
  logMessagingProviderError,
  messagingOutcome,
  recipientRateLimitKey,
  requireSharedServiceCaller,
  runIdempotentWrite,
  sendIdempotentResult,
  MessagingProviderError,
  type IdempotencyStore,
  type RateLimitStore,
  type SmsSender,
} from '@apicenter/runtime';
import { SendSmsService } from './features/send-sms/send-sms.service';
import { SmsMessagePayload, SmsRecipient } from './features/send-sms/send-sms.model';
import { GetSmsStatusService } from './features/get-sms-status/get-sms-status.service';
import { createSmsRepository } from './shared/sms-store';
import type { SmsRepositoryInterface } from './shared/sms-repository.interface';
import { resolveSmsSender, SmsSenderNotApprovedError } from './shared/project-sender';
import { createSmsSenderAdminHandler } from './shared/project-sender-admin';

const port = Number(process.env.PORT || 4011);
const sendLimit = Number(process.env.SMS_SEND_LIMIT_PER_RECIPIENT || 10);
const sendWindowMs = Number(process.env.SMS_SEND_LIMIT_WINDOW_MS || 60_000);
const idempotencyTtlMs = Number(process.env.SMS_IDEMPOTENCY_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const nodeEnv = process.env.NODE_ENV || 'development';

/** Audience the gateway signs control-plane application contexts for. */
const RUNTIME_AUDIENCE = 'apicenter-runtime:sms';
const DELIVERY_STATUSES = ['accepted', 'scheduled', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'read', 'canceled'] as const;

export interface SmsAppDependencies {
  /** The process's one Postgres pool; opened from DATABASE_URL when omitted. */
  pool?: Pool;
  store?: SmsRepositoryInterface;
  sender?: SmsSender;
  idempotencyStore?: IdempotencyStore;
  rateLimitStore?: RateLimitStore;
}

/** Builds the SMS runtime. Every store shares one Postgres pool. */
export function createSmsApp(deps: SmsAppDependencies = {}) {
  const pool = deps.pool ?? (process.env.DATABASE_URL
    ? createPostgresPool({ connectionString: process.env.DATABASE_URL, name: 'sms' })
    : undefined);
  const smsSender = deps.sender ?? createSmsSender();
  const smsStore = deps.store ?? createSmsRepository(pool);
  const sharedState = { databaseUrl: process.env.DATABASE_URL, schema: 'shared_sms', pool };
  const idempotencyStore = deps.idempotencyStore ?? createSharedIdempotencyStore(sharedState);
  const rateLimitStore = deps.rateLimitStore ?? createSharedRateLimitStore(sharedState);
  const sendSmsService = new SendSmsService(smsStore, smsSender);
  const getSmsStatusService = new GetSmsStatusService(smsStore);

  const { app, ok, fail } = createSharedServiceApp({
    serviceId: 'sms-gateway',
    health: {
      status: 'ok',
      service: 'sms-gateway',
      architecture: 'feature-sliced',
      provider: smsSender.provider,
    },
  });

  app.post('/send', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const body = req.body || {};
    if (Object.prototype.hasOwnProperty.call(body, 'templateId')) {
      return fail(res, 400, 'UNSUPPORTED_TEMPLATE_ID', 'templateId is no longer supported; send SMS content in message instead');
    }
    const { to, message } = body;

    if (!to || !message) {
      return fail(res, 400, 'INVALID_REQUEST', 'Recipient (to) and message are required');
    }

    try {
      new SmsRecipient(to);
      new SmsMessagePayload(message);
    } catch (error) {
      return fail(res, 400, 'INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid SMS request');
    }

    const idempotency = idempotencyKeyFor(req, caller, { namespace: 'sms', route: 'POST /send' });
    if (!idempotency.ok) return sendIdempotentResult(res, idempotency);

    let senderId: string | undefined;
    try {
      const projectSender = await smsStore.getProjectSender(caller.projectId, caller.environment);
      senderId = resolveSmsSender(body.senderId, projectSender?.senderId, smsSender.defaultSenderId);
    } catch (error) {
      if (error instanceof SmsSenderNotApprovedError) return fail(res, 403, error.code, error.message);
      return fail(res, 503, 'PROJECT_SENDER_UNAVAILABLE', 'Project SMS sender settings are unavailable');
    }

    if (nodeEnv === 'production' && !smsSender.configured(senderId)) {
      return fail(res, 503, 'SMS_PROVIDER_UNAVAILABLE', 'SMS delivery is not configured');
    }

    const result = await runIdempotentWrite({
      store: idempotencyStore,
      key: idempotency.key,
      body,
      ttlMs: idempotencyTtlMs,
      outcome: 'SMS delivery',
      limit: async () => {
        const limit = await rateLimitStore.consume(recipientRateLimitKey('sms:send', caller, to), { limit: sendLimit, windowMs: sendWindowMs });
        return limit.allowed ? undefined : createFailureResponse(429, 'RATE_LIMITED', 'SMS send limit exceeded for recipient.', {
          resetAt: new Date(limit.resetAt).toISOString(),
        });
      },
      execute: async () => createSuccessResponse(await sendSmsService.execute({ ...body, senderId }, caller), 201),
      classifyError: (error) => {
        if (error instanceof SmsDeliveryPolicyError) {
          return { performed: false, response: createFailureResponse(error.statusCode, error.code, error.message) };
        }
        // The provider's own answer stays in the log; callers get APICenter's message (ADR-0010).
        logMessagingProviderError('apicenter_sms_provider_error', error);
        if (!(error instanceof MessagingProviderError)) {
          return { performed: 'unknown', response: createFailureResponse(503, 'SMS_DELIVERY_OUTCOME_UNKNOWN', 'SMS delivery outcome could not be confirmed') };
        }
        const response = createFailureResponse(error.statusCode, 'PROVIDER_ERROR', error.message);
        // A refused send reached no one, so the same key may try again.
        return { performed: messagingOutcome(error) === 'not_sent' ? false : 'unknown', response };
      },
    });
    return sendIdempotentResult(res, result);
  });

  const smsSenderAdminHandler = createSmsSenderAdminHandler({
    store: smsStore,
    expectedToken: process.env.SMS_ADMIN_TOKEN,
    platformSenderConfigured: smsSender.hasPlatformSender(),
  });
  app.get('/admin/projects/:projectId/sms-sender/:environment', smsSenderAdminHandler);
  app.put('/admin/projects/:projectId/sms-sender/:environment', smsSenderAdminHandler);
  app.delete('/admin/projects/:projectId/sms-sender/:environment', smsSenderAdminHandler);

  // Verified provider delivery events, forwarded by the gateway with the internal delivery token.
  // /webhooks/twilio is the route before ADR-0010; the gateway now posts to /delivery-events.
  app.post(['/delivery-events', '/webhooks/twilio'], createDeliveryEventsHandler({
    expectedToken: process.env[DELIVERY_EVENTS_TOKEN_ENV],
    statuses: DELIVERY_STATUSES,
    // Before ADR-0010 the gateway posted Twilio events without naming the provider.
    defaultProvider: 'twilio',
    apply: (event) => smsStore.applyDeliveryEvent(event),
    label: 'SMS',
  }));

  app.get('/status/:messageId', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const messageId = Array.isArray(req.params.messageId) ? req.params.messageId[0] : req.params.messageId;
    const entry = await getSmsStatusService.execute(messageId, caller);

    if (!entry) {
      return fail(res, 404, 'NOT_FOUND', 'Message not found');
    }

    return ok(res, entry);
  });

  return app;
}

const app = createSmsApp();

if (require.main === module) {
  app.listen(port, () => {
    console.log(`[sms-gateway] listening on port ${port}`);
  });
}

export { app };
