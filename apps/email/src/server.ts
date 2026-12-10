import { Request, Response } from 'express';
import type { Pool } from 'pg';
import {
  DELIVERY_EVENTS_TOKEN_ENV,
  createDeliveryEventsHandler,
  createEmailSender,
  createFailureResponse,
  createPostgresPool,
  createSharedIdempotencyStore,
  createSharedRateLimitStore,
  createSharedServiceApp,
  createSuccessResponse,
  idempotencyKeyFor,
  logMessagingProviderError,
  messagingOutcome,
  recipientRateLimitKey,
  requireSharedServiceCaller,
  runIdempotentWrite,
  sendIdempotentResult,
  MessagingProviderError,
  type EmailSender,
  type IdempotencyStore,
  type RateLimitStore,
} from '@apicenter/runtime';
import { SendEmailService, defaultDailyLimit } from './features/send-email/send-email.service';
import { EmailRecipients, EmailSubject } from './features/send-email/send-email.model';
import { GetEmailStatusService } from './features/get-email-status/get-email-status.service';
import { createEmailStore } from './shared/email-store';
import type { EmailRepositoryInterface } from './shared/email-repository.interface';
import { DailyLimitReachedError, SenderNotApprovedError } from './shared/email-policy-errors';
import { createProjectSenderAdminHandler } from './shared/project-sender-admin';
import { createPlatformMessageAdminHandler } from './shared/platform-message-admin';

const port = Number(process.env.PORT || 4012);
/** Audience the gateway signs control-plane application contexts for. */
const RUNTIME_AUDIENCE = 'apicenter-runtime:email';
const nodeEnv = process.env.NODE_ENV || 'development';
const sendLimit = Number(process.env.EMAIL_SEND_LIMIT_PER_RECIPIENT || 20);
const sendWindowMs = Number(process.env.EMAIL_SEND_LIMIT_WINDOW_MS || 60_000);
const idempotencyTtlMs = Number(process.env.EMAIL_IDEMPOTENCY_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const DELIVERY_STATUSES = ['sent', 'delivered', 'delivery_delayed', 'bounced', 'complained', 'failed', 'suppressed', 'opened', 'clicked'] as const;

/** Email responses still carry `provider`, which is deprecated (ADR-0010). */
function announceDeprecatedProvider(res: Response) {
  res.setHeader('Deprecation', 'true');
  res.setHeader('Sunset', 'Mon, 01 Mar 2027 00:00:00 GMT');
}

export interface EmailAppDependencies {
  /** The process's one Postgres pool; opened from DATABASE_URL when omitted. */
  pool?: Pool;
  store?: EmailRepositoryInterface;
  sender?: EmailSender;
  idempotencyStore?: IdempotencyStore;
  rateLimitStore?: RateLimitStore;
}

/** Builds the email runtime. Every store shares one Postgres pool. */
export function createEmailApp(deps: EmailAppDependencies = {}) {
  const pool = deps.pool ?? (process.env.DATABASE_URL
    ? createPostgresPool({ connectionString: process.env.DATABASE_URL, name: 'email' })
    : undefined);
  const emailSender = deps.sender ?? createEmailSender();
  const emailStore = deps.store ?? createEmailStore(pool);
  const sharedState = { databaseUrl: process.env.DATABASE_URL, schema: 'shared_email', pool };
  const idempotencyStore = deps.idempotencyStore ?? createSharedIdempotencyStore(sharedState);
  const rateLimitStore = deps.rateLimitStore ?? createSharedRateLimitStore(sharedState);
  const sendEmailService = new SendEmailService(emailStore, emailSender);
  const getEmailStatusService = new GetEmailStatusService(emailStore);

  const { app, ok, fail } = createSharedServiceApp({
    serviceId: 'email-gateway',
    health: {
      status: 'ok',
      provider: emailSender.provider,
      deliveryConfigured: emailSender.configured(),
      architecture: 'enterprise-feature-sliced',
      nodeEnv,
    },
  });

  const projectSenderAdminHandler = createProjectSenderAdminHandler({
    store: emailStore,
    expectedToken: process.env.EMAIL_ADMIN_TOKEN,
    defaults: { fromAddress: process.env.EMAIL_FROM_ADDRESS || null, dailyLimit: defaultDailyLimit },
  });
  const platformMessageAdminHandler = createPlatformMessageAdminHandler({
    sendEmail: (input, owner, options) => sendEmailService.execute(input, owner, options),
    consumeRecipientLimit: (recipient) =>
      rateLimitStore.consume(`email:send:${recipient}`, { limit: sendLimit, windowMs: sendWindowMs }),
    expectedToken: process.env.EMAIL_ADMIN_TOKEN,
  });

  app.post('/send', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const body = req.body || {};
    if (Object.prototype.hasOwnProperty.call(body, 'templateId')) {
      return fail(res, 400, 'UNSUPPORTED_TEMPLATE_ID', 'templateId is no longer supported; send email content in html or text instead');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'templateVariables')) {
      return fail(res, 400, 'UNSUPPORTED_TEMPLATE_FIELD', 'templateVariables is no longer supported; send email content directly in html or text instead');
    }
    const { to, subject } = body;

    if (!to || !subject) {
      return fail(res, 400, 'INVALID_REQUEST', 'Recipient (to) and subject are required');
    }

    const hasHtml = typeof body.html === 'string' && body.html.trim().length > 0;
    const hasText = typeof body.text === 'string' && body.text.trim().length > 0;
    if (!hasHtml && !hasText) {
      return fail(res, 400, 'EMAIL_CONTENT_REQUIRED', 'Provide non-empty email content in html or text');
    }

    let recipients: string[];
    try {
      recipients = new EmailRecipients(to).getRecipients();
      new EmailSubject(subject);
    } catch (error) {
      return fail(res, 400, 'INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid email request');
    }

    const idempotency = idempotencyKeyFor(req, caller, { namespace: 'email', route: 'POST /send' });
    if (!idempotency.ok) return sendIdempotentResult(res, idempotency);

    if (nodeEnv === 'production' && (!emailSender.configured() || !process.env.EMAIL_FROM_ADDRESS)) {
      return fail(res, 503, 'EMAIL_PROVIDER_UNAVAILABLE', 'Email delivery is not configured');
    }

    const result = await runIdempotentWrite({
      store: idempotencyStore,
      key: idempotency.key,
      body,
      ttlMs: idempotencyTtlMs,
      outcome: 'email delivery',
      limit: async () => {
        for (const recipient of recipients) {
          const limit = await rateLimitStore.consume(recipientRateLimitKey('email:send', caller, recipient), {
            limit: sendLimit,
            windowMs: sendWindowMs,
          });
          if (!limit.allowed) {
            return createFailureResponse(429, 'RATE_LIMITED', 'Email send limit exceeded for recipient.', {
              resetAt: new Date(limit.resetAt).toISOString(),
            });
          }
        }
        return undefined;
      },
      execute: async () => createSuccessResponse(await sendEmailService.execute(body, caller), 201),
      classifyError: (error) => {
        if (error instanceof SenderNotApprovedError) {
          return { performed: false, response: createFailureResponse(403, error.code, error.message) };
        }
        if (error instanceof DailyLimitReachedError) {
          return { performed: false, response: createFailureResponse(429, error.code, error.message) };
        }
        // The provider's own answer stays in the log; callers get APICenter's message (ADR-0010).
        logMessagingProviderError('apicenter_email_provider_error', error);
        const response = createFailureResponse(502, 'PROVIDER_ERROR',
          error instanceof MessagingProviderError ? error.message : 'The email could not be sent');
        // A refused send reached no one, so the same key may try again; anything else may have been delivered.
        return { performed: messagingOutcome(error) === 'not_sent' ? false : 'unknown', response };
      },
    });
    if (result.response.status < 400) announceDeprecatedProvider(res);
    return sendIdempotentResult(res, result);
  });

  app.get('/admin/projects/:projectId/email-sender/:environment', projectSenderAdminHandler);
  app.put('/admin/projects/:projectId/email-sender/:environment', projectSenderAdminHandler);
  app.post('/admin/platform-messages', platformMessageAdminHandler);

  // Verified provider delivery events, forwarded by the gateway with the internal delivery token.
  // /webhooks/resend is the route before ADR-0010; the gateway now posts to /delivery-events.
  app.post(['/delivery-events', '/webhooks/resend'], createDeliveryEventsHandler({
    expectedToken: process.env[DELIVERY_EVENTS_TOKEN_ENV],
    statuses: DELIVERY_STATUSES,
    // Before ADR-0010 the gateway posted Resend events without naming the provider.
    defaultProvider: 'resend',
    apply: (event) => emailStore.applyDeliveryEvent(event),
    label: 'Email',
  }));

  app.get('/status/:messageId', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const messageId = Array.isArray(req.params.messageId) ? req.params.messageId[0] : req.params.messageId;
    const entry = await getEmailStatusService.execute(messageId, caller);

    if (!entry) {
      return fail(res, 404, 'NOT_FOUND', 'Message not found');
    }

    announceDeprecatedProvider(res);
    return ok(res, entry);
  });

  return app;
}

const app = createEmailApp();

if (require.main === module) {
  app.listen(port, () => {
    console.log(`[email-gateway] listening on port ${port}`);
  });
}

export { app };
