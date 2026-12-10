export const CONSOLE_ERROR_CODES = {
  unauthenticated: "UNAUTHENTICATED",
  noOrganizationAccess: "NO_ORGANIZATION_ACCESS",
  platformAdminRequired: "PLATFORM_ADMIN_REQUIRED",
  accessCheckUnavailable: "ACCESS_CHECK_UNAVAILABLE",
  authNotConfigured: "AUTH_NOT_CONFIGURED",
  internal: "INTERNAL_ERROR",
} as const;

export type ConsoleErrorCode = (typeof CONSOLE_ERROR_CODES)[keyof typeof CONSOLE_ERROR_CODES];

export const NO_ORGANIZATION_ACCESS_MESSAGE =
  "This Google account does not have APICenter access. Ask an organization admin to add your email, then sign in again.";
