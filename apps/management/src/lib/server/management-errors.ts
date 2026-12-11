import "server-only";
import { CONSOLE_ERROR_CODES, NO_ORGANIZATION_ACCESS_MESSAGE } from "../console-errors";

export class ManagementAuthError extends Error {
  readonly code = CONSOLE_ERROR_CODES.unauthenticated;

  constructor(message = "Management authentication required") {
    super(message);
    this.name = "ManagementAuthError";
  }
}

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

export class ManagementConfigError extends Error {
  readonly code = CONSOLE_ERROR_CODES.authNotConfigured;

  constructor(message: string) {
    super(message);
    this.name = "ManagementConfigError";
  }
}

export class AccessCheckUnavailableError extends Error {
  readonly code = CONSOLE_ERROR_CODES.accessCheckUnavailable;

  constructor(
    email: string,
    readonly reason: string,
  ) {
    super(`Could not confirm APICenter access for ${email}. APICenter may be starting up or busy; try again in a few seconds.`);
    this.name = "AccessCheckUnavailableError";
  }
}
