import "server-only";
import { CONSOLE_ERROR_CODES } from "../console-errors";
import { AccessCheckUnavailableError, ManagementAccessError, ManagementAuthError, ManagementConfigError } from "./management-errors";

/**
 * The response for a console request whose caller could not be established or allowed. Only a missing or
 * rejected credential is 401, the one status that signs the browser out. A failed membership lookup is 503,
 * so the console retries; a known person without access is 403; anything else, including broken sign-in
 * settings, is 500, so a server fault never reads as "sign in again".
 */
export function sessionErrorResponse(error: unknown): Response {
  if (error instanceof AccessCheckUnavailableError) {
    console.error("management access check unavailable", { reason: error.reason });
    return failure(503, error.code, error.message, { "retry-after": "2" });
  }
  if (error instanceof ManagementAccessError) {
    return failure(403, error.code, error.message);
  }
  if (error instanceof ManagementAuthError) {
    return failure(401, error.code, "Your sign-in has expired or is not valid. Sign in again.");
  }
  if (error instanceof ManagementConfigError) {
    console.error("management sign-in is misconfigured", { reason: error.message });
    return failure(500, error.code, "Sign-in is not set up correctly on this console. Ask a platform operator to check its configuration.");
  }
  console.error("management request failed", error);
  return failure(500, CONSOLE_ERROR_CODES.internal, "Something went wrong on the console server. Try again in a moment.");
}

function failure(status: number, code: string, message: string, headers?: Record<string, string>) {
  return Response.json({ success: false, error: { code, message } }, { status, ...(headers ? { headers } : {}) });
}
