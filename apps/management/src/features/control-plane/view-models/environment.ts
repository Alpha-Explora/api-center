"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { observabilityKeys } from "./observability";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

function useScope() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return { organizationId, projectId: project.id, kind };
}

export function useEnvironmentUsage(options: { enabled?: boolean } = {}) {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({
    queryKey: cpKeys.usage(organizationId, projectId, kind),
    queryFn: () => controlPlane.usage(organizationId, projectId, kind),
    enabled: options.enabled ?? true,
  });
}

export function useEnvironmentPlan() {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({ queryKey: cpKeys.plan(organizationId, projectId, kind), queryFn: () => controlPlane.plan(organizationId, projectId, kind) });
}

export function useAssignPlan(callbacks?: MutationCallbacks<unknown, string>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (planKey: string) => controlPlane.assignPlan(organizationId, projectId, kind, planKey),
    { invalidates: () => [
        cpKeys.plan(organizationId, projectId, kind),
        cpKeys.liveReadiness(organizationId, projectId),
        observabilityKeys.quotaUsage(organizationId, projectId, kind),
      ],
    },
    callbacks,
  );
}
