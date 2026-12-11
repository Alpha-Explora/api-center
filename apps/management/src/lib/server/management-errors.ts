// Why a console request could not be served. Route handlers map these with instanceof
// (session-error-response.ts); nothing is classified by its message.

import "server-only";
import { CONSOLE_ERROR_CODES, NO_ORGANIZATION_ACCESS_MESSAGE } from "../console-errors";

/** No credential, or one that was rejected (expired, forged, unverified email). Answers 401. */
export class ManagementAuthError extends Error {
  readonly code = CONSOLE_ERROR_CODES.unauthenticated;

  constructor(message = "Management authentication required") {
    super(message);
    this.name = "ManagementAuthError";
  }
}

/** A known person who may not use this console or route. Answers 403. */
export class ManagementAccessError extends Error {
  constructor(
    readonly code: typeof CONSOLE_ERROR_CODES.noOrganizationAccess | typeof CONSOLE_ERROR_CODES.platformAdminRequired,
    message: string,
  ) {
    super(message);
    this.name = "ManagementAccessError";
  }

  static noOrganizationAccess() {
    return new ManagementAccessError(CONSOLE_ERROR_CODES.noOrganizationAccess, NO_ORGANIZATION_ACCESS_MESSAGE);
  }

  static platformAdminRequired() {
    return new ManagementAccessError(CONSOLE_ERROR_CODES.platformAdminRequired, "Platform administrator required");
  }
}

/** The console's sign-in settings are missing or invalid. Answers 500; signing in again cannot fix it. */
export class ManagementConfigError extends Error {
  readonly code = CONSOLE_ERROR_CODES.authNotConfigured;

  constructor(message: string) {
    super(message);
    this.name = "ManagementConfigError";
  }
}

/** The membership lookup failed, so access is unknown rather than denied. Answers 503; worth retrying. */
export class AccessCheckUnavailableError extends Error {
  readonly code = CONSOLE_ERROR_CODES.accessCheckUnavailable;

  constructor(
    email: string,
    /** Why the lookup failed, for server logs; not shown to people. */
    readonly reason: string,
  ) {
    super(`Could not confirm APICenter access for ${email}. APICenter may be starting up or busy; try again in a few seconds.`);
    this.name = "AccessCheckUnavailableError";
  }
}
