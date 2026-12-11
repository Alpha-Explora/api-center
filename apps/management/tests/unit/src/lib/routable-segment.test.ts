import { describe, expect, it, vi } from "vitest";
import { isRoutableSegment } from "@/lib/routable-segment";
import { proxyControlPlane } from "@/lib/server/control-plane-proxy";

const ORG = "6f1c1d1e-0000-4000-8000-000000000401";

describe("routable path segments", () => {
  it("accepts plus-addressed emails and phone numbers, which the gateway's member routes take", () => {
    expect(isRoutableSegment("jane+ops@acme.example")).toBe(true);
    expect(isRoutableSegment("+639171234567")).toBe(true);
  });

  it("refuses traversal and characters the proxy cannot route", () => {
    for (const value of ["..", ".", "a/b", "jane ops@acme.example", "x".repeat(321)]) expect(isRoutableSegment(value)).toBe(false);
  });

  it("is the rule the proxy applies, so the People page never offers an action the proxy refuses", async () => {
    const forward = vi.fn(async () => Response.json({ success: true }));
    const authenticate = vi.fn(async () => ({ session: {} as never, gatewayHeaders: {} }));
    for (const email of ["jane+ops@acme.example", "jane ops@acme.example"]) {
      const response = await proxyControlPlane(new Request("http://console.test/x", { method: "DELETE" }), ["organizations", ORG, "members", email], {
        authenticate,
        forward,
      });
      expect(response.status === 404, email).toBe(!isRoutableSegment(email));
    }
  });
});
