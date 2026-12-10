import "server-only";
import { OAuth2Client } from "google-auth-library";
import {
  createLocalDevSession,
  getManagementAuthConfig,
  resolveManagementSessionFromGoogleClaims,
  type GoogleClaims,
  type MembershipLookupFn,
  type ManagementSession,
} from "./management-auth";
import { lookupOrganizationMemberships } from "./organization-membership";
import { isSecureConsole, sessionKeyFrom, sessionTokenFromCookies, verifySessionToken, type SessionKey } from "./console-session";
import { ManagementAuthError, ManagementConfigError } from "./management-errors";

type RequireSessionInput = {
  env?: Record<string, string | undefined>;
  authorizationHeader?: string | null;
  verifier?: GoogleSessionVerifier;
  membershipLookup?: MembershipLookupFn;
};

export type GoogleSessionVerifier = {
  verifyIdToken: (idToken: string, audience: string) => Promise<GoogleClaims>;
};

export async function requireManagementSession(
  input: RequireSessionInput = {},
): Promise<ManagementSession> {
  const config = getManagementAuthConfig(input.env);

  if (config.mode === "local-dev") {
    return createLocalDevSession();
  }

  const token = getBearerToken(input.authorizationHeader);
  if (!token) {
    throw new ManagementAuthError();
  }

  if (!config.googleClientId) {
    throw new ManagementConfigError("GOOGLE_CLIENT_ID or NEXT_PUBLIC_GOOGLE_CLIENT_ID is required");
  }

  const verifier = input.verifier ?? createGoogleVerifier();
  let claims: GoogleClaims;
  try {
    claims = await verifier.verifyIdToken(token, config.googleClientId);
  } catch (error) {
    throw new ManagementAuthError(`Google ID token was rejected: ${error instanceof Error ? error.message : "invalid token"}`);
  }

  return resolveManagementSessionFromGoogleClaims(
    claims,
    input.membershipLookup ?? lookupOrganizationMemberships,
  );
}

function getBearerToken(authorizationHeader: string | null | undefined) {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return undefined;
  }

  return authorizationHeader.slice("Bearer ".length).trim() || undefined;
}

function createGoogleVerifier(): GoogleSessionVerifier {
  const client = new OAuth2Client();

  return {
    verifyIdToken: async (idToken, audience) => {
      const ticket = await client.verifyIdToken({ idToken, audience });
      const payload = ticket.getPayload();
      if (!payload) {
        throw new Error("Google ID token payload is empty");
      }
      return payload;
    },
  };
}

export type ConsoleIdentity = {
  session: ManagementSession;
  gatewayHeaders: Record<string, string>;
  googleToken?: string;
};

type AuthenticateDependencies = {
  env?: Record<string, string | undefined>;
  verifier?: GoogleSessionVerifier;
  membershipLookup?: MembershipLookupFn;
  sessionKey?: SessionKey;
};

export async function authenticateConsoleRequest(request: Request, dependencies: AuthenticateDependencies = {}): Promise<ConsoleIdentity> {
  const env = dependencies.env ?? process.env;
  const config = getManagementAuthConfig(env);
  if (config.mode === "local-dev") return { session: createLocalDevSession(), gatewayHeaders: {} };

  const token = sessionTokenFromCookies(request.headers.get("cookie"), isSecureConsole(request.url, env));
  if (token) {
    const key = dependencies.sessionKey ?? sessionKeyFrom(env.MANAGEMENT_SESSION_SIGNING_KEY);
    if (!key) throw new ManagementConfigError("MANAGEMENT_SESSION_SIGNING_KEY is not configured");
    const claims = verifySessionToken(key, token);
    const session = await resolveManagementSessionFromGoogleClaims(
      { sub: claims.subject, email: claims.email, email_verified: true, name: claims.name },
      dependencies.membershipLookup ?? lookupOrganizationMemberships,
    );
    return { session, gatewayHeaders: { "x-apicenter-user-session": token } };
  }

  const authorization = request.headers.get("authorization");
  const session = await requireManagementSession({
    env,
    authorizationHeader: authorization,
    verifier: dependencies.verifier,
    membershipLookup: dependencies.membershipLookup,
  });
  const googleToken = getBearerToken(authorization);
  return { session, gatewayHeaders: googleToken ? { "x-apicenter-user-token": googleToken } : {}, ...(googleToken ? { googleToken } : {}) };
}

export function isSameOriginRequest(request: Request, env: Record<string, string | undefined> = process.env): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const allowed = new Set<string>([new URL(request.url).origin]);
  const configured = env.MANAGEMENT_PUBLIC_BASE_URL?.trim();
  if (configured) {
    try {
      allowed.add(new URL(configured).origin);
    } catch {
    }
  }
  return allowed.has(origin);
}
