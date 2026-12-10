import { GoogleOAuthCredential } from '../../shared/credential-resolver';
import { verifySignedOAuthState } from '../../shared/oauth-state.signer';
import { postGoogleTokenRequest } from '../../shared/google-provider';

const googleTokenUrl = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';

function assertStateIssuedForCredential(state: unknown, credential: GoogleOAuthCredential): void {
  let verified: Record<string, unknown> | null;
  try {
    verified = verifySignedOAuthState(typeof state === 'string' ? state : undefined);
  } catch {
    verified = null;
  }

  const matches =
    verified !== null &&
    verified.projectId === credential.projectId &&
    verified.environment === credential.environment &&
    verified.redirectUri === credential.redirectUri;
  if (!matches) {
    throw {
      status: 400,
      code: 'INVALID_OAUTH_STATE',
      message: 'state must come from an authorization request for this project, environment, and redirect URI.',
    };
  }
}

/** The request body fields the token exchange reads. */
export interface TokenExchangeRequest {
  code?: string;
  codeVerifier?: unknown;
  state?: unknown;
}

export class TokenExchangeService {
  async execute(payload: TokenExchangeRequest, credential: GoogleOAuthCredential) {
    const { code, codeVerifier } = payload;

    assertStateIssuedForCredential(payload.state, credential);

    if (!code) {
      throw { status: 400, code: 'INVALID_TOKEN_EXCHANGE_REQUEST', message: 'code is required.' };
    }

    const tokenPayload = new URLSearchParams({
      client_id: credential.clientId,
      client_secret: credential.clientSecret,
      code,
      redirect_uri: credential.redirectUri,
      grant_type: 'authorization_code',
    });

    if (typeof codeVerifier === 'string' && codeVerifier) {
      tokenPayload.set('code_verifier', codeVerifier);
    }

    const body = await postGoogleTokenRequest('token_exchange', googleTokenUrl, tokenPayload, {
      rejectedCode: 'GOOGLE_TOKEN_EXCHANGE_REJECTED',
      rejectedMessage: 'Google rejected the authorization code. Start a new sign-in.',
      failedCode: 'GOOGLE_TOKEN_EXCHANGE_FAILED',
      failedMessage: 'Google token exchange failed.',
    });

    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token || null,
      idToken: body.id_token,
      expiresIn: body.expires_in,
      tokenType: body.token_type,
      scope: body.scope,
    };
  }
}
