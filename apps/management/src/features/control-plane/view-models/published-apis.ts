"use client";
import { useQuery } from "@tanstack/react-query";
import { publishedApis, type PublishApiInput, type UpdateApiInput } from "../data/published-apis";
import type { EnvironmentKind } from "../model/control-plane";
import type { AccessRequest, PublishedApi } from "../model/published-apis";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

export const apiKeys = {
  list: (organizationId: string, projectId: string, kind: EnvironmentKind) => [...cpKeys.environment(organizationId, projectId, kind), "apis"] as const,
  accessRequests: (organizationId: string, projectId: string) => [...cpKeys.project(organizationId, projectId), "api-access-requests"] as const,
  catalog: (organizationId: string) => ["cp", organizationId, "api-catalog"] as const,
};

export function useApisQuery(organizationId: string | undefined, projectId: string | undefined, kind: EnvironmentKind, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: apiKeys.list(organizationId ?? "none", projectId ?? "none", kind),
    queryFn: () => publishedApis.list(organizationId as string, projectId as string, kind),
    enabled: Boolean(organizationId && projectId) && (options.enabled ?? true),
  });
}

export function useEnvironmentApis() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return useApisQuery(organizationId, project.id, kind);
}

function useApiChange() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return { organizationId, projectId: project.id, kind, invalidates: () => [apiKeys.list(organizationId, project.id, kind), apiKeys.catalog(organizationId)] };
}

export function usePublishApi(callbacks?: MutationCallbacks<PublishedApi, PublishApiInput>) {
  const { organizationId, projectId, kind, invalidates } = useApiChange();
  return useControlPlaneMutation((input: PublishApiInput) => publishedApis.publish(organizationId, projectId, kind, input), { invalidates }, callbacks);
}

export function useUpdateApi(apiId: string, callbacks?: MutationCallbacks<PublishedApi, UpdateApiInput>) {
  const { organizationId, projectId, kind, invalidates } = useApiChange();
  return useControlPlaneMutation((input: UpdateApiInput) => publishedApis.update(organizationId, projectId, kind, apiId, input), { invalidates }, callbacks);
}

export function useAccessRequests() {
  const { organizationId, project } = useProjectEnvironment();
  return useQuery({ queryKey: apiKeys.accessRequests(organizationId, project.id), queryFn: () => publishedApis.accessRequests(organizationId, project.id) });
}

export type AccessDecision = { request: AccessRequest; approve: boolean; reason?: string };

export function useDecideAccessRequest(callbacks?: MutationCallbacks<AccessRequest, AccessDecision>) {
  const { organizationId, project } = useProjectEnvironment();
  return useControlPlaneMutation(
    ({ request, approve, reason }: AccessDecision) => publishedApis.decide(organizationId, request.id, approve, approve ? undefined : reason),
    {
      invalidates: (_, { request }) => [apiKeys.accessRequests(organizationId, project.id), cpKeys.project(organizationId, request.consumerProjectId), cpKeys.approvalsRoot],
      when: "settled",
    },
    callbacks,
  );
}
