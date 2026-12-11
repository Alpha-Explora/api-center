import { isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "@/app/(management)/settings/page";

/** Every string and prop value in a server component's output: what its RSC payload would carry. */
function serializedValues(node: ReactNode, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) serializedValues(child, out);
    return out;
  }
  if (isValidElement(node)) {
    for (const [key, value] of Object.entries(node.props as Record<string, unknown>)) {
      if (key === "children") serializedValues(value as ReactNode, out);
      else out.push(JSON.stringify(value) ?? "");
    }
  }
  return out;
}

describe("Settings page", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does not put server configuration in the page every visitor receives", () => {
    vi.stubEnv("API_CENTER_BASE_URL", "https://gateway-internal.run.app");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "acme-prod-123");
    vi.stubEnv("MANAGEMENT_ENVIRONMENT", "live");

    const payload = serializedValues(SettingsPage()).join("\n");

    expect(payload).not.toContain("gateway-internal");
    expect(payload).not.toContain("acme-prod-123");
    expect(payload).not.toContain("LIVE");
  });
});
