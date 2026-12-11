import { describe, expect, it } from "vitest";
import { getDeploymentConfigCheck } from "../../../../../src/lib/server/deployment-config";
import { checkManagementAuthConfig, isDeployedOrLive } from "../../../../../src/lib/server/management-auth";

const completeEnv = {
  API_CENTER_BASE_URL: "https://api.apicenter.itsandbox.site",
  API_CENTER_PLATFORM_ADMIN_SECRET: "server-secret",
  NEXT_PUBLIC_API_CENTER_BASE_URL: "https://api.apicenter.itsandbox.site",
  MANAGEMENT_AUTH_MODE: "google",
  MANAGEMENT_ENVIRONMENT: "test",
  NEXT_PUBLIC_MANAGEMENT_ENV: "test",
  MANAGEMENT_PUBLIC_BASE_URL: "https://api-center-management-test.itsandbox.site",
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
};

describe("deployment config check", () => {
  it("accepts a complete deployed Google sign-in configuration", () => {
    const check = getDeploymentConfigCheck({ ...completeEnv, K_SERVICE: "apicenter-management-test" });
    expect(check).toMatchObject({ isDeployed: true, authMode: "google", blocked: false, managementEnvironment: "test", missingEnv: [] });
  });

  it("detects a deployed local-dev runtime and marks it blocked", () => {
    const check = getDeploymentConfigCheck({ ...completeEnv, K_SERVICE: "apicenter-management-test", MANAGEMENT_AUTH_MODE: "local-dev" });
    expect(check.isDeployed).toBe(true);
    expect(check.authMode).toBe("local-dev");
    expect(check.blocked).toBe(true);
  });

  it("treats Cloud Run as deployed even without a public base URL", () => {
    const check = getDeploymentConfigCheck({ K_SERVICE: "apicenter-management-test", MANAGEMENT_AUTH_MODE: "local-dev" });
    expect(check.isDeployed).toBe(true);
    expect(check.blocked).toBe(true);
  });

  it("does not treat localhost as deployed", () => {
    expect(isDeployedOrLive({ MANAGEMENT_PUBLIC_BASE_URL: "http://localhost:3000" })).toBe(false);
  });

  it("agrees with the server routes on every auth setting, so the pages never open a console the routes refuse", () => {
    const cases: Record<string, string | undefined>[] = [
      { MANAGEMENT_ENVIRONMENT: "live" },
      { MANAGEMENT_ENVIRONMENT: "live", MANAGEMENT_AUTH_MODE: "local-dev" },
      { MANAGEMENT_AUTH_MODE: "Google" },
      { MANAGEMENT_AUTH_MODE: "google" },
      { MANAGEMENT_AUTH_MODE: "google", GOOGLE_CLIENT_ID: "server-only-client-id" },
      { MANAGEMENT_ENVIRONMENT: "staging" },
      {},
    ];
    for (const env of cases) {
      const check = getDeploymentConfigCheck(env);
      expect(check.blocked, JSON.stringify(env)).toBe(!checkManagementAuthConfig(env).ok);
    }
  });

  it("blocks a live console without a sign-in mode even when it runs locally", () => {
    const check = getDeploymentConfigCheck({ MANAGEMENT_ENVIRONMENT: "live" });
    expect(check).toMatchObject({ blocked: true, authMode: "unset" });
    expect(check.blockedReason).toContain("MANAGEMENT_AUTH_MODE is required");
  });

  it("passes the Google client ID the routes verify against to the sign-in button", () => {
    const check = getDeploymentConfigCheck({ MANAGEMENT_AUTH_MODE: "google", GOOGLE_CLIENT_ID: "server-client-id" });
    expect(check).toMatchObject({ blocked: false, authMode: "google", googleClientId: "server-client-id" });
  });

  it("reports missing deployed env vars without returning secret values", () => {
    const check = getDeploymentConfigCheck({ K_SERVICE: "apicenter-management-test", API_CENTER_PLATFORM_ADMIN_SECRET: "server-secret" });
    expect(check.missingEnv).toContain("API_CENTER_BASE_URL");
    expect(check.missingEnv).toContain("MANAGEMENT_PUBLIC_BASE_URL");
    expect(JSON.stringify(check)).not.toContain("server-secret");
  });
});
