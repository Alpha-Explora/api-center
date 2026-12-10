import { GoogleOAuthCredential } from '../../shared/credential-resolver';
import { postGoogleTokenRequest } from '../../shared/google-provider';

const googleTokenUrl = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';

/** The request body fields the token refresh reads. */
export interface TokenRefreshRequest {
  refreshToken?: string;
}

export class TokenRefreshService {
  async execute(payload: TokenRefreshRequest, credential: GoogleOAuthCredential) {
    const { refreshToken } = payload;

    if (!refreshToken) {
      throw { status: 400, code: 'INVALID_REFRESH_REQUEST', message: 'refreshToken is required.' };
    }

    const refreshPayload = new URLSearchParams({
      client_id: credential.clientId,
      client_secret: credential.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });

    const body = await postGoogleTokenRequest('token_refresh', googleTokenUrl, refreshPayload, {
      rejectedCode: 'GOOGLE_TOKEN_REFRESH_REJECTED',
      rejectedMessage: 'Google rejected the refresh token. Sign the user in again.',
      failedCode: 'GOOGLE_TOKEN_REFRESH_FAILED',
      failedMessage: 'Google token refresh failed.',
    });

    return {
      accessToken: body.access_token,
      refreshToken,
      idToken: body.id_token,
      expiresIn: body.expires_in,
      tokenType: body.token_type,
      scope: body.scope,
    };
  }
}
