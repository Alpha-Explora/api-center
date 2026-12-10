import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-center/client-core", () => ({ request }));

import { callAll, callPage } from "@/features/control-plane/data/http";
import { controlPlane } from "@/features/control-plane/data/control-plane-repository";

describe("callPage", () => {
  afterEach(() => request.mockReset());

  it("returns the page and the next cursor, and passes a cursor back", async () => {
    request.mockResolvedValueOnce({ data: [{ email: "a@x.test" }], meta: { nextCursor: "abc" } });
    const first = await callPage(z.object({ email: z.string() }), "organizations/o/members?limit=100");
    expect(first).toEqual({ items: [{ email: "a@x.test" }], nextCursor: "abc" });

    request.mockResolvedValueOnce({ data: [{ email: "b@x.test" }] });
    const second = await callPage(z.object({ email: z.string() }), "organizations/o/members?limit=100", "abc");
    expect(request).toHaveBeenLastCalledWith("/api/local/control-plane/organizations/o/members?limit=100&cursor=abc");
    expect(second.nextCursor).toBeNull();
  });
});

describe("callAll", () => {
  afterEach(() => request.mockReset());

  it("reads every page, so a list past 200 entries is not cut short", async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ email: `m${from + index}@x.test`, role: "developer", status: "active", identityLinked: true }));
    request
      .mockResolvedValueOnce({ data: page(0, 200), meta: { nextCursor: "p2" } })
      .mockResolvedValueOnce({ data: page(200, 5), meta: { nextCursor: null } });

    const members = await controlPlane.members("o");

    expect(members).toHaveLength(205);
    expect(request).toHaveBeenNthCalledWith(1, "/api/local/control-plane/organizations/o/members?limit=200");
    expect(request).toHaveBeenNthCalledWith(2, "/api/local/control-plane/organizations/o/members?limit=200&cursor=p2");
  });

  it("fails loudly instead of returning a silent subset when the list never ends", async () => {
    request.mockResolvedValue({ data: [{ email: "a@x.test" }], meta: { nextCursor: "again" } });
    await expect(callAll(z.object({ email: z.string() }), "organizations/o/members?limit=200", 3)).rejects.toThrow("too many to show");
    expect(request).toHaveBeenCalledTimes(3);
  });
});
