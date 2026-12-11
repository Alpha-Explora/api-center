import { Request, Response } from 'express';
import {
  createMemoryRateLimitStore,
  createSharedServiceApp,
  fail,
  ok,
} from '@apicenter/runtime';
import { AuthorizeService } from './features/authorize/authorize.service';
import { TokenExchangeService } from './features/token-exchange/token-exchange.service';
import { TokenRefreshService } from './features/token-refresh/token-refresh.service';
import { LogoutService } from './features/logout/logout.service';
import { VerifyTokenService } from './features/verify-token/verify-token.service';
import { createVerifyTokenRouteHandler } from './features/verify-token/verify-token.route-handler';
import { GoogleOAuthCredential, resolveGoogleOAuthCredential } from './shared/credential-resolver';
import { SecretManagerClientSecretReader } from './shared/client-secret-reader';
import { createOAuthAppStore } from './shared/oauth-app-store';
import { getStateSecret } from './shared/oauth-state.signer';
import { createOAuthAppAdminHandler } from './shared/oauth-app-admin';
import { gauthErrorResponse } from './shared/google-provider';
import { readRequestProject } from './shared/request-project';

// Throws at startup in production when GOOGLE_OAUTH_STATE_SECRET is missing, so the service never runs unsigned.
getStateSecret(process.env);

const port = Number(process.env.PORT || 4013);
const authorizeLimit = Number(process.env.GAUTH_AUTHORIZE_LIMIT_PER_SUBJECT || 20);
const authorizeWindowMs = Number(process.env.GAUTH_AUTHORIZE_LIMIT_WINDOW_MS || 60_000);
// In memory per instance, capped so caller-chosen subjects (login hints) cannot grow it without bound.
const rateLimitStore = createMemoryRateLimitStore({ maxKeys: Number(process.env.GAUTH_RATE_LIMIT_MAX_KEYS || 10_000) });
const credentialDependencies = {
  store: createOAuthAppStore(process.env),
  secrets: new SecretManagerClientSecretReader(),
  env: process.env,
};
const oauthAppAdminHandler = createOAuthAppAdminHandler({
  store: credentialDependencies.store,
  expectedToken: process.env.GAUTH_ADMIN_TOKEN,
});

const { app } = createSharedServiceApp({
  serviceId: 'gauth-gateway',
  health: {
    status: 'ok',
    provider: 'google',
    architecture: 'enterprise-feature-sliced',
    configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  },
});

const authorizeService = new AuthorizeService();
const tokenExchangeService = new TokenExchangeService();
const tokenRefreshService = new TokenRefreshService();
const logoutService = new LogoutService();
const verifyTokenService = new VerifyTokenService({
  store: credentialDependencies.store,
  env: process.env,
});

app.all('/admin/oauth-apps/:projectId/:environment', oauthAppAdminHandler);

/**
 * The project and environment come from the verified control-plane context (see readRequestProject).
 * Production requires it; outside production the headers stand in for local development.
 */
async function resolveCredentialForRequest(req: Request, res: Response): Promise<GoogleOAuthCredential | null> {
  const redirectUri = typeof req.body?.redirectUri === 'string' ? req.body.redirectUri : null;
  const project = readRequestProject(req);
  if (!project.ok) {
    fail(res, project.status, project.code, project.message);
    return null;
  }
  let resolved;
  try {
    resolved = await resolveGoogleOAuthCredential(
      { projectId: project.projectId, environment: project.environment, redirectUri },
      credentialDependencies,
    );
  } catch {
    fail(res, 503, 'OAUTH_APP_LOOKUP_FAILED', 'Google OAuth app registration could not be read.');
    return null;
  }

  if (!resolved.ok) {
    fail(res, resolved.status, resolved.code, resolved.message);
    return null;
  }
  return resolved.credential;
}

app.post('/oauth/authorize', async (req: Request, res: Response) => {
  const payload = req.body || {};
  const credential = await resolveCredentialForRequest(req, res);

  if (!credential) {
    return;
  }

  const subject = payload.loginHint || payload.redirectUri || req.ip || 'anonymous';
  const limit = await rateLimitStore.consume(
    `gauth:authorize:${credential.projectId}:${credential.environment}:${String(subject).toLowerCase()}`,
    {
      limit: authorizeLimit,
      windowMs: authorizeWindowMs,
    },
  );
  if (!limit.allowed) {
    return fail(res, 429, 'RATE_LIMITED', 'Google authorization request limit exceeded.', {
      resetAt: new Date(limit.resetAt).toISOString(),
    });
  }

  try {
    return ok(res, authorizeService.execute(payload, credential));
  } catch (err) {
    const failure = gauthErrorResponse(err, { status: 500, code: 'GOOGLE_AUTHORIZE_FAILED', message: 'The authorization URL could not be built.' });
    return fail(res, failure.status, failure.code, failure.message, failure.details);
  }
});

app.post('/oauth/token', async (req: Request, res: Response) => {
  const credential = await resolveCredentialForRequest(req, res);

  if (!credential) {
    return;
  }

  try {
    const result = await tokenExchangeService.execute(req.body || {}, credential);
    return ok(res, result);
  } catch (err) {
    const failure = gauthErrorResponse(err, { status: 502, code: 'GOOGLE_TOKEN_EXCHANGE_FAILED', message: 'Google token exchange failed.' });
    return fail(res, failure.status, failure.code, failure.message, failure.details);
  }
});

app.post('/oauth/token/refresh', async (req: Request, res: Response) => {
  const credential = await resolveCredentialForRequest(req, res);

  if (!credential) {
    return;
  }

  try {
    const result = await tokenRefreshService.execute(req.body || {}, credential);
    return ok(res, result);
  } catch (err) {
    const failure = gauthErrorResponse(err, { status: 502, code: 'GOOGLE_TOKEN_REFRESH_FAILED', message: 'Google token refresh failed.' });
    return fail(res, failure.status, failure.code, failure.message, failure.details);
  }
});

app.post('/oauth/logout', async (req: Request, res: Response) => {
  const project = readRequestProject(req);
  if (!project.ok) return fail(res, project.status, project.code, project.message);
  try {
    const result = await logoutService.execute(req.body || {});
    return ok(res, result);
  } catch (err) {
    const failure = gauthErrorResponse(err, { status: 502, code: 'GOOGLE_LOGOUT_FAILED', message: 'Google token revocation failed.' });
    return fail(res, failure.status, failure.code, failure.message);
  }
});

app.post('/verify-token', createVerifyTokenRouteHandler(verifyTokenService));

if (require.main === module) {
  app.listen(port, () => {
    console.log(`[gauth-gateway] listening on port ${port}`);
  });
}

export { app };
