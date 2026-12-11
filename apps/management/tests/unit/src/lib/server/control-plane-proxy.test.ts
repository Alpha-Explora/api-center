import { describe, expect, it, vi } from "vitest";
import { proxyControlPlane } from "@/lib/server/control-plane-proxy";
import { ManagementAuthError } from "@/lib/server/management-errors";

const ORG = "6f1c1d1e-0000-4000-8000-000000000401";

function setup(sessionOk = true) {
  const authenticate = vi.fn(async () => {
    if (!sessionOk) throw new ManagementAuthError();
    return { session: {} as never, gatewayHeaders: { "x-apicenter-user-session": "console-session" } };
  });
  const forward = vi.fn<(path: string, init?: unknown) => Promise<Response>>(async () => Response.json({ success: true, data: [] }));
  return { authenticate, forward, deps: { authenticate, forward } as never };
}

describe("proxyControlPlane", () => {
  it("forwards to the gateway as the signed-in member", async () => {
    const { forward, deps } = setup();
    const request = new Request(`http://console.test/api/local/control-plane/organizations/${ORG}/projects?x=1`, {
      method: "POST",
      headers: { authorization: "Bearer google-id-token" },
      body: JSON.stringify({ slug: "shop", name: "Shop" }),
    });

    const response = await proxyControlPlane(request, ["organizations", ORG, "projects"], deps);

    expect(response.status).toBe(200);
    expect(forward).toHaveBeenCalledWith(`/api/v1/admin/control-plane/organizations/${ORG}/projects?x=1`, {
      method: "POST",
      body: JSON.stringify({ slug: "shop", name: "Shop" }),
      headers: { "x-apicenter-user-session": "console-session" },
      timeoutMs: 20_000,
    });
  });

  it("refuses a change that another site sends, before authenticating", async () => {
    const { authenticate, forward, deps } = setup();
    const request = new Request(`http://console.test/api/local/control-plane/organizations/${ORG}/projects`, {
      method: "POST",
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    expect((await proxyControlPlane(request, ["organizations", ORG, "projects"], deps)).status).toBe(403);
    expect(authenticate).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it("keeps member emails intact in member routes", async () => {
    const { forward, deps } = setup();
    const request = new Request("http://console.test/x", { method: "DELETE", headers: { authorization: "Bearer t" } });
    await proxyControlPlane(request, ["organizations", ORG, "members", "dev@example.com"], deps);
    expect(forward.mock.calls[0][0]).toBe(`/api/v1/admin/control-plane/organizations/${ORG}/members/dev%40example.com`);
  });

  it("keeps a phone number intact when removing a test recipient", async () => {
    const { forward, deps } = setup();
    const request = new Request("http://console.test/x", { method: "DELETE", headers: { authorization: "Bearer t" } });
    const segments = ["organizations", ORG, "projects", "prj_aaaaaaaaaaaaaaaaaaaaaaaa", "test-recipients", "+639171234567"];
    expect((await proxyControlPlane(request, segments, deps)).status).toBe(200);
    expect(forward.mock.calls[0][0]).toBe(`/api/v1/admin/control-plane/organizations/${ORG}/projects/prj_aaaaaaaaaaaaaaaaaaaaaaaa/test-recipients/%2B639171234567`);
  });

  it("reaches the cross-organization approvals queue", async () => {
    const { forward, deps } = setup();
    const request = new Request("http://console.test/api/local/control-plane/approvals", { headers: { authorization: "Bearer t" } });
    expect((await proxyControlPlane(request, ["approvals"], deps)).status).toBe(200);
    expect(forward.mock.calls[0][0]).toBe("/api/v1/admin/control-plane/approvals");
  });

  it("reaches the platform-wide audit log, leaving the operator check to the gateway", async () => {
    const { forward, deps } = setup();
    const request = new Request("http://console.test/api/local/control-plane/audit-events?limit=50", { headers: { authorization: "Bearer t" } });
    expect((await proxyControlPlane(request, ["audit-events"], deps)).status).toBe(200);
    expect(forward.mock.calls[0][0]).toBe("/api/v1/admin/control-plane/audit-events?limit=50");
    expect(forward.mock.calls[0][1]).toMatchObject({ method: "GET", headers: { "x-apicenter-user-session": "console-session" } });
  });

  it("rejects paths outside the control-plane API and traversal", async () => {
    const { forward, deps } = setup();
    const request = new Request("http://console.test/x", { headers: { authorization: "Bearer t" } });
    for (const segments of [["registry", "register"], ["organizations", "..", "admin"], ["organizations", "a/b"], []]) {
      expect((await proxyControlPlane(request, segments, deps)).status).toBe(404);
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it("requires a management session", async () => {
    const { forward, deps } = setup(false);
    const response = await proxyControlPlane(new Request("http://console.test/x"), ["capabilities"], deps);
    expect(response.status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
  });

  it("acts as the platform only when there is no user token (local development)", async () => {
    const { forward, deps } = setup();
    await proxyControlPlane(new Request("http://console.test/x"), ["capabilities"], deps);
    expect(forward.mock.calls[0][1]).toMatchObject({ method: "GET", headers: {} });
  });
});
