import { Request, Response } from 'express';
import type { Pool } from 'pg';
import {
  SmsDeliveryPolicyError,
  createFailureResponse,
  createPostgresPool,
  createSharedIdempotencyStore,
  createSharedRateLimitStore,
  createSharedServiceApp,
  createSuccessResponse,
  createEmailSender,
  createSmsSender,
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
  type SmsSender,
} from '@apicenter/runtime';
import { GenerateOtpService } from './features/generate-otp/generate-otp.service';
import { VerifyOtpService } from './features/verify-otp/verify-otp.service';
import { GetOtpStatusService } from './features/get-otp-status/get-otp-status.service';
import { OtpTarget } from './features/generate-otp/generate-otp.model';
import { createOtpRepository } from './shared/otp-store';
import type { OtpRepositoryInterface } from './shared/otp-repository.interface';
import { createOtpSettingsAdminHandler } from './shared/project-settings-admin';

const port = Number(process.env.PORT || 4014);
const nodeEnv = process.env.NODE_ENV || 'development';
const idempotencyTtlMs = Number(process.env.OTP_IDEMPOTENCY_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const generateLimit = Number(process.env.OTP_GENERATE_LIMIT_PER_TARGET || 3);
const generateWindowMs = Number(process.env.OTP_GENERATE_LIMIT_WINDOW_MS || 60_000);
const verifyLimit = Number(process.env.OTP_VERIFY_LIMIT_PER_OTP || 5);
const verifyWindowMs = Number(process.env.OTP_VERIFY_LIMIT_WINDOW_MS || 60_000);

/** Audience the gateway signs control-plane application contexts for. */
const RUNTIME_AUDIENCE = 'apicenter-runtime:otp';

export interface OtpAppDependencies {
  /** The process's one Postgres pool; opened from DATABASE_URL when omitted. */
  pool?: Pool;
  store?: OtpRepositoryInterface;
  senders?: { sms: SmsSender; email: EmailSender };
  idempotencyStore?: IdempotencyStore;
  rateLimitStore?: RateLimitStore;
}

/** Builds the OTP runtime. Every store shares one Postgres pool. */
export function createOtpApp(deps: OtpAppDependencies = {}) {
  const pool = deps.pool ?? (process.env.DATABASE_URL
    ? createPostgresPool({ connectionString: process.env.DATABASE_URL, name: 'otp' })
    : undefined);
  const store = deps.store ?? createOtpRepository(pool);
  const senders = deps.senders ?? { sms: createSmsSender(), email: createEmailSender() };
  const sharedState = { databaseUrl: process.env.DATABASE_URL, schema: 'shared_otp', pool };
  const idempotencyStore = deps.idempotencyStore ?? createSharedIdempotencyStore(sharedState);
  const rateLimitStore = deps.rateLimitStore ?? createSharedRateLimitStore(sharedState);
  const generateOtpService = new GenerateOtpService(store, senders);
  const verifyOtpService = new VerifyOtpService(store);
  const getOtpStatusService = new GetOtpStatusService(store);

  const { app, ok, fail } = createSharedServiceApp({
    serviceId: 'otp-gateway',
    health: {
      status: 'ok',
      service: 'otp-gateway',
      architecture: 'enterprise-feature-sliced',
      recordStore: pool || process.env.DATABASE_URL ? 'postgres' : 'memory',
    },
  });

  app.post('/generate', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const { recipient, target, channel } = req.body || {};
    const rawTarget = recipient || target;

    if (!rawTarget || !channel) {
      return fail(res, 400, 'INVALID_REQUEST', 'recipient and channel are required');
    }
    if (channel !== 'sms' && channel !== 'email') {
      return fail(res, 400, 'INVALID_CHANNEL', 'channel must be "sms" or "email"');
    }
    try {
      new OtpTarget(rawTarget, channel);
    } catch (error) {
      return fail(res, 400, 'INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid OTP target');
    }

    const idempotency = idempotencyKeyFor(req, caller, { namespace: 'otp', route: 'POST /generate' });
    if (!idempotency.ok) return sendIdempotentResult(res, idempotency);

    if (nodeEnv === 'production') {
      const providerConfigured = channel === 'sms'
        ? senders.sms.configured()
        : senders.email.configured() && Boolean(process.env.EMAIL_FROM_ADDRESS);
      if (!providerConfigured) return fail(res, 503, 'OTP_PROVIDER_UNAVAILABLE', 'OTP delivery provider is not configured');
    }

    const result = await runIdempotentWrite({
      store: idempotencyStore,
      key: idempotency.key,
      body: req.body,
      ttlMs: idempotencyTtlMs,
      outcome: 'OTP delivery',
      limit: async () => {
        const limit = await rateLimitStore.consume(recipientRateLimitKey('otp:generate', caller, rawTarget), {
          limit: generateLimit,
          windowMs: generateWindowMs,
        });
        return limit.allowed ? undefined : createFailureResponse(429, 'RATE_LIMITED', 'OTP generation limit exceeded for target.', {
          resetAt: new Date(limit.resetAt).toISOString(),
        });
      },
      execute: async () => createSuccessResponse(await generateOtpService.execute(req.body, caller), 201),
      classifyError: (error) => {
        if (error instanceof SmsDeliveryPolicyError) {
          return { performed: false, response: createFailureResponse(error.statusCode, error.code, error.message) };
        }
        // The provider's own answer stays in the log; callers get APICenter's message (ADR-0010).
        logMessagingProviderError('apicenter_otp_provider_error', error);
        const message = error instanceof MessagingProviderError ? error.message : 'The code could not be delivered';
        // A refused send reached no one, so the same key may try again; anything else may have been delivered.
        return messagingOutcome(error) === 'not_sent'
          ? { performed: false, response: createFailureResponse(502, 'DELIVERY_FAILED', message) }
          : { performed: 'unknown', response: createFailureResponse(502, 'DELIVERY_FAILED', message) };
      },
    });
    return sendIdempotentResult(res, result);
  });

  app.post('/verify', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const { otpId, code } = req.body || {};

    if (!otpId || !code) {
      return fail(res, 400, 'INVALID_REQUEST', 'otpId and code are required');
    }

    const idempotency = idempotencyKeyFor(req, caller, { namespace: 'otp', route: 'POST /verify' });
    if (!idempotency.ok) return sendIdempotentResult(res, idempotency);

    const result = await runIdempotentWrite({
      store: idempotencyStore,
      key: idempotency.key,
      body: req.body,
      ttlMs: idempotencyTtlMs,
      outcome: 'OTP verification',
      limit: async () => {
        const limit = await rateLimitStore.consume(`otp:verify:${otpId}`, { limit: verifyLimit, windowMs: verifyWindowMs });
        return limit.allowed ? undefined : createFailureResponse(429, 'RATE_LIMITED', 'OTP verification limit exceeded.', {
          resetAt: new Date(limit.resetAt).toISOString(),
        });
      },
      execute: async () => {
        const outcome = await verifyOtpService.execute(req.body, caller);
        // A failed verification is an error response, so `data.verified` is always true (OtpVerifyResponse).
        return outcome.verified
          ? createSuccessResponse(outcome)
          : createFailureResponse(outcome.reason === 'OTP_NOT_FOUND' ? 404 : 400, outcome.reason,
            `OTP verification failed: ${outcome.reason}`);
      },
      classifyError: () => ({
        performed: 'unknown',
        response: createFailureResponse(503, 'OTP_VERIFICATION_OUTCOME_UNKNOWN', 'OTP verification outcome could not be confirmed'),
      }),
    });
    return sendIdempotentResult(res, result);
  });

  app.get('/status/:otpId', async (req: Request, res: Response) => {
    const caller = requireSharedServiceCaller(req, res, { runtimeAudience: RUNTIME_AUDIENCE });
    if (!caller) return;
    const otpId = Array.isArray(req.params.otpId) ? req.params.otpId[0] : req.params.otpId;
    const result = await getOtpStatusService.execute(otpId, caller);

    if (!result) {
      return fail(res, 404, 'OTP_NOT_FOUND', 'OTP not found');
    }

    return ok(res, result);
  });

  const otpSettingsAdminHandler = createOtpSettingsAdminHandler({
    store,
    expectedToken: process.env.OTP_ADMIN_TOKEN,
  });
  app.get('/admin/projects/:projectId/otp-settings/:environment', otpSettingsAdminHandler);
  app.put('/admin/projects/:projectId/otp-settings/:environment', otpSettingsAdminHandler);
  app.delete('/admin/projects/:projectId/otp-settings/:environment', otpSettingsAdminHandler);

  return app;
}

const app = createOtpApp();

if (require.main === module) {
  app.listen(port, () => {
    console.log(`[otp-gateway] listening on port ${port}`);
  });
}

export { app };
