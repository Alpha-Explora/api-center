import { createSignedOAuthState, OAUTH_STATE_TTL_MS } from '../../shared/oauth-state.signer';
import { GoogleOAuthCredential } from '../../shared/credential-resolver';

const googleAuthBaseUrl = process.env.GOOGLE_AUTH_BASE_URL || 'https://accounts.google.com/o/oauth2/v2/auth';

function normalizeScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) {
    return ['openid', 'email'];
  }
  const unique = [...new Set(scopes.filter((scope) => typeof scope === 'string' && scope.trim()))];
  return unique.length > 0 ? unique : ['openid', 'email'];
}

export class AuthorizeService {
  execute(payload: Record<string, unknown>, credential: GoogleOAuthCredential) {
    // PKCE uses S256 only: a `plain` challenge is the verifier itself, so anyone who sees the URL can redeem the code.
    if (payload.codeChallengeMethod !== undefined && payload.codeChallengeMethod !== 'S256') {
      throw { status: 400, code: 'UNSUPPORTED_PKCE_METHOD', message: 'codeChallengeMethod must be S256.' };
    }

    // The state always names the project, environment and redirect URI, so token exchange can check them.
    const state = createSignedOAuthState({
      projectId: credential.projectId,
      environment: credential.environment,
      redirectUri: credential.redirectUri,
      callerState: typeof payload.state === 'string' ? payload.state : undefined,
    });
    const scopes = normalizeScopes(payload.scopes);

    const params = new URLSearchParams({
      client_id: credential.clientId,
      redirect_uri: credential.redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      access_type: payload.accessType === 'offline' ? 'offline' : 'online',
      include_granted_scopes: payload.includeGrantedScopes === false ? 'false' : 'true',
      prompt: typeof payload.prompt === 'string' ? payload.prompt : 'consent',
    });

    if (typeof payload.loginHint === 'string' && payload.loginHint) {
      params.set('login_hint', payload.loginHint);
    }

    if (typeof payload.codeChallenge === 'string' && payload.codeChallenge) {
      params.set('code_challenge', payload.codeChallenge);
      params.set('code_challenge_method', 'S256');
    }

    const authorizationUrl = `${googleAuthBaseUrl}?${params.toString()}`;

    return {
      authorizationUrl,
      state,
      credentialSource: credential.source,
      // The state stops verifying at this time, so the token exchange must happen before it.
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
    };
  }
}
