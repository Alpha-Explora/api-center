// Error codes the console's own /api/local routes answer with. Shared by the server routes that send them
// and the browser code that reads them, so this module must stay free of server-only imports.

export const CONSOLE_ERROR_CODES = {
  /** No credential, or one that was rejected: 401. */
  unauthenticated: "UNAUTHENTICATED",
  /** A Google account with no APICenter membership: 403. */
  noOrganizationAccess: "NO_ORGANIZATION_ACCESS",
  /** A signed-in person who is not a platform operator, on a platform-only route: 403. */
  platformAdminRequired: "PLATFORM_ADMIN_REQUIRED",
  /** The membership lookup failed, so access is unknown: 503, worth retrying. */
  accessCheckUnavailable: "ACCESS_CHECK_UNAVAILABLE",
  /** The console's own sign-in settings are missing or invalid: 500. */
  authNotConfigured: "AUTH_NOT_CONFIGURED",
  /** Anything unexpected: 500. */
  internal: "INTERNAL_ERROR",
} as const;

export type ConsoleErrorCode = (typeof CONSOLE_ERROR_CODES)[keyof typeof CONSOLE_ERROR_CODES];

export const NO_ORGANIZATION_ACCESS_MESSAGE =
  "This Google account does not have APICenter access. Ask an organization admin to add your email, then sign in again.";
