"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { observabilityKeys } from "./observability";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

// Environment-wide reads of the current project environment: its usage and its quota plan.

function useScope() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return { organizationId, projectId: project.id, kind };
}

/** Requests admitted and refused in the environment, by application and action. */
export function useEnvironmentUsage(options: { enabled?: boolean } = {}) {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({
    queryKey: cpKeys.usage(organizationId, projectId, kind),
    queryFn: () => controlPlane.usage(organizationId, projectId, kind),
    enabled: options.enabled ?? true,
  });
}

/** The quota plan the environment is on, or null. */
export function useEnvironmentPlan() {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({ queryKey: cpKeys.plan(organizationId, projectId, kind), queryFn: () => controlPlane.plan(organizationId, projectId, kind) });
}

/** Moves the environment to a plan; the plan sets the daily allowance and whether live can be set up, so both refresh. */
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
