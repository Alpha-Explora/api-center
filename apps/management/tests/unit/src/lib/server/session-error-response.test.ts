import { describe, expect, it, vi } from "vitest";
import { NO_ORGANIZATION_ACCESS_MESSAGE } from "@/lib/console-errors";
import { SessionTokenError } from "@/lib/server/console-session";
import { AccessCheckUnavailableError, ManagementAccessError, ManagementAuthError, ManagementConfigError } from "@/lib/server/management-errors";
import { sessionErrorResponse } from "@/lib/server/session-error-response";

describe("sessionErrorResponse", () => {
  it("answers 503 with Retry-After when the access check could not run, so the console retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = sessionErrorResponse(new AccessCheckUnavailableError("dana@acme.example", "aborted due to timeout"));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    const body = await response.json();
    expect(body.error.code).toBe("ACCESS_CHECK_UNAVAILABLE");
    expect(body.error.message).not.toContain("aborted");
  });

  it("answers 403 for an account without a membership", async () => {
    const response = sessionErrorResponse(ManagementAccessError.noOrganizationAccess());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toEqual({ code: "NO_ORGANIZATION_ACCESS", message: NO_ORGANIZATION_ACCESS_MESSAGE });
  });

  it("answers 403 for a member on a platform-only route", async () => {
    const response = sessionErrorResponse(ManagementAccessError.platformAdminRequired());
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("PLATFORM_ADMIN_REQUIRED");
  });

  it("answers 401 for a missing or rejected credential, including an expired session", async () => {
    for (const error of [new ManagementAuthError(), new SessionTokenError("Session has expired")]) {
      const response = sessionErrorResponse(error);
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe("UNAUTHENTICATED");
    }
  });

  it("answers 500, not 401, when sign-in is misconfigured, so nobody is signed out in a loop", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = sessionErrorResponse(new ManagementConfigError("MANAGEMENT_SESSION_SIGNING_KEY must be an Ed25519 private JWK"));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("AUTH_NOT_CONFIGURED");
    expect(body.error.message).not.toContain("JWK");
  });

  it("answers 500 for an unknown error without echoing its message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = sessionErrorResponse(new Error("ECONNRESET at internal-host:5432"));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("internal-host");
  });
});
