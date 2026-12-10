"use client";
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { observability } from "../data/observability";
import { quotas } from "../data/quotas";
import type { EnvironmentKind } from "../model/control-plane";
import type { QuotaPolicyChange } from "../model/quota-edit";
import type { QuotaPolicy, QuotaPolicyBody, SharedQuotaPolicyBody } from "../model/quotas";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { observabilityKeys } from "./observability";
import { cpKeys } from "./query-keys";

export const quotaKeys = {
  /** The project's own policies and the shared ceilings covering it, both environments. */
  project: (organizationId: string, projectId: string) => [...cpKeys.project(organizationId, projectId), "quota-policies"] as const,
  organization: (organizationId: string) => ["cp", organizationId, "quota-policies"] as const,
};

/**
 * What a change to one policy makes stale. A shared ceiling is listed on every project it covers, so its
 * change refreshes the whole organization; a project policy refreshes that project's policies and meters.
 */
function policyChangeKeys(organizationId: string, policy: Pick<QuotaPolicy, "scope" | "projectId" | "environmentKind">): QueryKey[] {
  if (policy.scope === "shared" || !policy.projectId) return [["cp", organizationId]];
  return [
    quotaKeys.project(organizationId, policy.projectId),
    quotaKeys.organization(organizationId),
    observabilityKeys.quotaUsage(organizationId, policy.projectId, policy.environmentKind),
  ];
}

export function useProjectQuotaPolicies(organizationId: string, projectId: string) {
  return useQuery({ queryKey: quotaKeys.project(organizationId, projectId), queryFn: () => quotas.projectPolicies(organizationId, projectId) });
}

/** Every policy in the organization; organization owners and admins only. */
export function useOrganizationQuotaPolicies(organizationId: string) {
  return useQuery({ queryKey: quotaKeys.organization(organizationId), queryFn: () => quotas.organizationPolicies(organizationId) });
}

/** How full each shared ceiling is; refreshed every minute while the page is open. */
export function useSharedQuotaUsage(organizationId: string) {
  return useQuery({
    queryKey: observabilityKeys.sharedQuotaUsage(organizationId),
    queryFn: () => observability.sharedQuotaUsage(organizationId),
    refetchInterval: 60_000,
  });
}

/** Flips a policy between active and disabled. */
export function useToggleQuotaPolicyStatus(organizationId: string, callbacks?: MutationCallbacks<QuotaPolicy, QuotaPolicy>) {
  return useControlPlaneMutation(
    (policy: QuotaPolicy) => quotas.setStatus(organizationId, policy.id, policy.status === "active" ? "disabled" : "active"),
    { invalidates: (_, policy) => policyChangeKeys(organizationId, policy) },
    callbacks,
  );
}

export function useUpdateQuotaPolicy(organizationId: string, policy: QuotaPolicy, callbacks?: MutationCallbacks<QuotaPolicy, QuotaPolicyChange>) {
  return useControlPlaneMutation(
    (change: QuotaPolicyChange) => quotas.update(organizationId, policy.id, change),
    { invalidates: () => policyChangeKeys(organizationId, policy) },
    callbacks,
  );
}

export function useRemoveQuotaPolicy(organizationId: string, callbacks?: MutationCallbacks<unknown, QuotaPolicy>) {
  return useControlPlaneMutation(
    (policy: QuotaPolicy) => quotas.remove(organizationId, policy.id),
    { invalidates: (_, policy) => policyChangeKeys(organizationId, policy) },
    callbacks,
  );
}

export function useCreateProjectPolicy(
  organizationId: string,
  projectId: string,
  kind: EnvironmentKind,
  callbacks?: MutationCallbacks<QuotaPolicy, QuotaPolicyBody>,
) {
  return useControlPlaneMutation(
    (body: QuotaPolicyBody) => quotas.createProjectPolicy(organizationId, projectId, body),
    { invalidates: () => policyChangeKeys(organizationId, { scope: "project", projectId, environmentKind: kind }) },
    callbacks,
  );
}

export function useCreateSharedPolicy(organizationId: string, callbacks?: MutationCallbacks<QuotaPolicy, SharedQuotaPolicyBody>) {
  return useControlPlaneMutation(
    (body: SharedQuotaPolicyBody) => quotas.createSharedPolicy(organizationId, body),
    { invalidates: () => [["cp", organizationId]] },
    callbacks,
  );
}
