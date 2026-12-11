import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useControlPlaneMutation } from "@/features/control-plane/view-models/mutation";
import { quotaKeys, useRemoveQuotaPolicy } from "@/features/control-plane/view-models/quotas";
import type { QuotaPolicy } from "@/features/control-plane/model/quotas";

vi.mock("@/features/control-plane/data/quotas", () => ({
  quotas: { remove: vi.fn(async (_organizationId: string, id: string) => ({ id, deleted: true })) },
}));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidated: unknown[] = [];
  vi.spyOn(client, "invalidateQueries").mockImplementation(async (filters) => {
    invalidated.push(filters?.queryKey);
  });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { invalidated, wrapper };
}

afterEach(() => vi.restoreAllMocks());

describe("useControlPlaneMutation", () => {
  it("refreshes the hook's keys before the view's own success reaction", async () => {
    const { invalidated, wrapper } = setup();
    const seen: unknown[][] = [];
    const { result } = renderHook(
      () => useControlPlaneMutation(async (name: string) => name.toUpperCase(), { invalidates: (_, name) => [["cp", "org_1", name]] }, {
        onSuccess: () => seen.push([...invalidated]),
      }),
      { wrapper },
    );
    await act(() => result.current.mutateAsync("projects"));
    expect(invalidated).toEqual([["cp", "org_1", "projects"]]);
    expect(seen).toEqual([[["cp", "org_1", "projects"]]]);
  });

  it("leaves the cache alone after a failure unless the change may have partly applied", async () => {
    const fail = async () => {
      throw new Error("refused");
    };
    const success = setup();
    const onSuccessOnly = renderHook(() => useControlPlaneMutation(fail, { invalidates: () => [["cp", "a"]] }), { wrapper: success.wrapper });
    act(() => onSuccessOnly.result.current.mutate());
    await waitFor(() => expect(onSuccessOnly.result.current.isError).toBe(true));
    expect(success.invalidated).toEqual([]);

    const settled = setup();
    const onSettled = renderHook(() => useControlPlaneMutation(fail, { invalidates: () => [["cp", "b"]], when: "settled" }), { wrapper: settled.wrapper });
    act(() => onSettled.result.current.mutate());
    await waitFor(() => expect(onSettled.result.current.isError).toBe(true));
    expect(settled.invalidated).toEqual([["cp", "b"]]);
  });
});

describe("quota policy changes", () => {
  const policy = (scope: "project" | "shared"): QuotaPolicy =>
    ({ id: "qp_1", scope, projectId: scope === "project" ? "prj_1" : null, environmentKind: "live" }) as QuotaPolicy;

  it("refresh only the project a project policy belongs to", async () => {
    const { invalidated, wrapper } = setup();
    const { result } = renderHook(() => useRemoveQuotaPolicy("org_1"), { wrapper });
    await act(() => result.current.mutateAsync(policy("project")));
    expect(invalidated).toContainEqual(quotaKeys.project("org_1", "prj_1"));
    expect(invalidated).not.toContainEqual(["cp", "org_1"]);
  });

  it("refresh the whole organization for a shared ceiling, which every covered project lists", async () => {
    const { invalidated, wrapper } = setup();
    const { result } = renderHook(() => useRemoveQuotaPolicy("org_1"), { wrapper });
    await act(() => result.current.mutateAsync(policy("shared")));
    expect(invalidated).toEqual([["cp", "org_1"]]);
  });
});
