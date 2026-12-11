import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/local/deployment/route";
import { ManagementAccessError, ManagementAuthError } from "@/lib/server/management-errors";

const access = vi.hoisted(() => ({ requirePlatformAdministrator: vi.fn() }));
vi.mock("@/lib/server/organization-access", () => access);

const request = new Request("https://console.test/api/local/deployment");

describe("GET /api/local/deployment", () => {
  beforeEach(() => {
    vi.stubEnv("API_CENTER_BASE_URL", "https://gateway-internal.run.app");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "acme-prod-123");
    vi.stubEnv("API_CENTER_PLATFORM_ADMIN_SECRET", "platform-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("gives platform operators the deployment settings, without the secret itself", async () => {
    access.requirePlatformAdministrator.mockResolvedValue({ platformAdmin: true });
    const response = await GET(request);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({ apiCenterBaseUrl: "https://gateway-internal.run.app", googleCloudProject: "acme-prod-123", hasPlatformSecret: true });
    expect(JSON.stringify(body)).not.toContain("platform-secret");
  });

  it("refuses members who are not platform operators", async () => {
    access.requirePlatformAdministrator.mockRejectedValue(ManagementAccessError.platformAdminRequired());
    const response = await GET(request);
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain("gateway-internal");
  });

  it("refuses visitors who are not signed in", async () => {
    access.requirePlatformAdministrator.mockRejectedValue(new ManagementAuthError());
    const response = await GET(request);
    expect(response.status).toBe(401);
    expect(JSON.stringify(await response.json())).not.toContain("acme-prod-123");
  });
});
