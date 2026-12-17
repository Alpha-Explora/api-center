"use client";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { featureAccess } from "../data/features";
import type { EnvironmentKind } from "../model/control-plane";
import type { FeatureChange, FeatureScope, featurePauseSchema, ProjectPayoutFeature } from "../model/features";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { payoutsKey } from "./payouts";
import { cpKeys } from "./query-keys";

export const featureKeys = {
  root: ["features"] as const,
  environment: (scope: FeatureScope) => ["features", scope.organizationId, scope.projectId, scope.kind] as const,
  projectSwitch: (scope: FeatureScope, feature: ProjectPayoutFeature) =>
    ["payout-project-switch", scope.organizationId, scope.projectId, scope.kind, feature] as const,
  pauses: (kind: EnvironmentKind) => ["payout-pauses", kind] as const,
  operators: ["platform-operators"] as const,
};

export function useFeatures(scope: FeatureScope) {
  return useQuery({ queryKey: featureKeys.environment(scope), queryFn: () => featureAccess.list(scope) });
}

export function useRequestFeature(scope: FeatureScope, change: FeatureChange, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (reason: string) => featureAccess.request(scope, { ...change, reason }),
    { invalidates: () => [featureKeys.environment(scope), cpKeys.approvalsRoot] },
    callbacks,
  );
}

export function useCancelFeatureRequest(scope: FeatureScope, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (requestId: string) => featureAccess.cancel(scope, requestId),
    { invalidates: () => [featureKeys.environment(scope), cpKeys.approvalsRoot] },
    callbacks,
  );
}

type FeatureDecision = { approve: true; destinationVerified?: true } | { approve: false; note: string };

export function useDecideFeatureRequest(requestId: string, scope: FeatureScope, callbacks?: MutationCallbacks<unknown, FeatureDecision>) {
  return useControlPlaneMutation(
    (decision: FeatureDecision) => featureAccess.decide(requestId, decision),
    { invalidates: () => [cpKeys.approvalsRoot, featureKeys.environment(scope)] },
    callbacks,
  );
}

export function useProjectSwitch(scope: FeatureScope, feature: ProjectPayoutFeature) {
  return useQuery({ queryKey: featureKeys.projectSwitch(scope, feature), queryFn: () => featureAccess.projectSwitch(scope, feature) });
}

export function useSetProjectSwitch(scope: FeatureScope, feature: ProjectPayoutFeature, callbacks?: MutationCallbacks<unknown, boolean>) {
  return useControlPlaneMutation(
    (enabled: boolean) => featureAccess.setProjectSwitch(scope, feature, enabled),
    { invalidates: () => [featureKeys.projectSwitch(scope, feature), payoutsKey(scope.organizationId, scope.projectId, scope.kind)] },
    callbacks,
  );
}

type FeaturePause = z.infer<typeof featurePauseSchema>;

export function useFeaturePauses(kind: EnvironmentKind) {
  return useQuery({ queryKey: featureKeys.pauses(kind), queryFn: () => featureAccess.pauses(kind) });
}

export function useToggleFeaturePause(kind: EnvironmentKind, callbacks?: MutationCallbacks<unknown, { row: FeaturePause; reason: string }>) {
  return useControlPlaneMutation(
    ({ row, reason }: { row: FeaturePause; reason: string }) => featureAccess.setPause(kind, row.feature, !row.paused, reason),
    { invalidates: () => [featureKeys.pauses(kind), featureKeys.root] },
    callbacks,
  );
}

export function usePlatformOperators() {
  return useQuery({ queryKey: featureKeys.operators, queryFn: featureAccess.operators });
}

export function useChangeOperator(callbacks?: MutationCallbacks<unknown, { email: string; method: "PUT" | "DELETE" }>) {
  return useControlPlaneMutation(
    (input: { email: string; method: "PUT" | "DELETE" }) => featureAccess.changeOperator(input.email, input.method),
    { invalidates: () => [featureKeys.operators] },
    callbacks,
  );
}
