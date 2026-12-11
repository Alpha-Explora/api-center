"use client";
import { useQueries, useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { lifecycle } from "../data/lifecycle";
import { publishedApis } from "../data/published-apis";
import { workloadBindings } from "../data/workload-bindings";
import type { Application, EnvironmentKind } from "../model/control-plane";
import type { CatalogApi } from "../model/published-apis";
import type { WorkloadBinding, WorkloadBindingBody } from "../model/workload-bindings";
import { environmentCredentialsKey } from "./environment-inventory";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { usePagedList } from "./paged-list";
import { useProjectEnvironment } from "./project-environment";
import { apiKeys } from "./published-apis";
import { cpKeys } from "./query-keys";

export function useApplicationsQuery(
  organizationId: string | undefined,
  projectId: string | undefined,
  kind: EnvironmentKind,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: cpKeys.applications(organizationId ?? "none", projectId ?? "none", kind),
    queryFn: () => controlPlane.applications(organizationId as string, projectId as string, kind),
    enabled: Boolean(organizationId && projectId) && (options.enabled ?? true),
  });
}

export function useApplicationNames(organizationId: string, projectIds: readonly string[], kind: EnvironmentKind) {
  const results = useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: cpKeys.applications(organizationId, projectId, kind),
      queryFn: () => controlPlane.applications(organizationId, projectId, kind),
    })),
  });
  return new Map(results.flatMap((query) => (query.data ?? []).map((application) => [application.id, application.name] as const)));
}

function useScope() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return { organizationId, projectId: project.id, kind };
}

export function useEnvironmentApplications() {
  const { organizationId, projectId, kind } = useScope();
  return useApplicationsQuery(organizationId, projectId, kind);
}

export function useCreateApplication(callbacks?: MutationCallbacks<Application, { name: string; slug: string }>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (input: { name: string; slug: string }) => controlPlane.createApplication(organizationId, projectId, kind, input),
    { invalidates: () => [cpKeys.applications(organizationId, projectId, kind)] },
    callbacks,
  );
}

export function useSetApplicationStatus(applicationId: string, callbacks?: MutationCallbacks<unknown, "active" | "suspended">) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (status: "active" | "suspended") => lifecycle.setApplicationStatus(organizationId, projectId, kind, applicationId, status),
    { invalidates: () => [cpKeys.applications(organizationId, projectId, kind)] },
    callbacks,
  );
}

export function grantsKey(organizationId: string, projectId: string, kind: EnvironmentKind, applicationId: string) {
  return [...cpKeys.application(organizationId, projectId, kind, applicationId), "grants"] as const;
}

export function useApplicationGrants(applicationId: string) {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({
    queryKey: grantsKey(organizationId, projectId, kind, applicationId),
    queryFn: () => controlPlane.grants(organizationId, projectId, kind, applicationId),
  });
}

export function useGrantActions(applicationId: string, callbacks?: MutationCallbacks<void, { capability: string; action: string }[]>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    async (entries: { capability: string; action: string }[]) => {
      for (const entry of entries) await controlPlane.grant(organizationId, projectId, kind, applicationId, entry);
    },
    { invalidates: () => [grantsKey(organizationId, projectId, kind, applicationId)], when: "settled" },
    callbacks,
  );
}

export function useRevokeGrants(applicationId: string, callbacks?: MutationCallbacks<number, string[]>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    async (grantIds: string[]) => {
      for (const grantId of grantIds) await controlPlane.revokeGrant(organizationId, projectId, kind, applicationId, grantId);
      return grantIds.length;
    },
    { invalidates: () => [grantsKey(organizationId, projectId, kind, applicationId)], when: "settled" },
    callbacks,
  );
}

export const outgoingRequestsKey = (organizationId: string, projectId: string) => [...apiKeys.accessRequests(organizationId, projectId), "outgoing"] as const;

export function useApiCatalog(organizationId: string | undefined) {
  return useQuery({
    queryKey: apiKeys.catalog(organizationId ?? "none"),
    queryFn: () => publishedApis.catalog(organizationId as string),
    enabled: Boolean(organizationId),
  });
}

export function useOutgoingRequests() {
  const { organizationId, projectId } = useScope();
  return useQuery({ queryKey: outgoingRequestsKey(organizationId, projectId), queryFn: () => publishedApis.outgoingRequests(organizationId, projectId) });
}

type AccessRequestInput = { api: CatalogApi; action: string };

export function useRequestApiAccess(
  applicationId: string,
  callbacks?: MutationCallbacks<Awaited<ReturnType<typeof publishedApis.requestAccess>>, AccessRequestInput>,
) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (input: AccessRequestInput) => publishedApis.requestAccess(organizationId, projectId, kind, applicationId, { apiId: input.api.id, action: input.action }),
    {
      invalidates: (outcome) =>
        outcome?.kind === "granted" ? [grantsKey(organizationId, projectId, kind, applicationId)] : [outgoingRequestsKey(organizationId, projectId)],
    },
    callbacks,
  );
}

const credentialsKey = (organizationId: string, projectId: string, kind: EnvironmentKind, applicationId: string) =>
  [...cpKeys.application(organizationId, projectId, kind, applicationId), "credentials"] as const;

export function useApplicationCredentials(applicationId: string) {
  const { organizationId, projectId, kind } = useScope();
  return usePagedList(credentialsKey(organizationId, projectId, kind, applicationId), (cursor) =>
    controlPlane.credentials(organizationId, projectId, kind, applicationId, cursor),
  );
}

function useCredentialChangeKeys(applicationId: string) {
  const { organizationId, projectId, kind } = useScope();
  return () => [credentialsKey(organizationId, projectId, kind, applicationId), environmentCredentialsKey(organizationId, projectId, kind)];
}

export function useIssueCredential(
  applicationId: string,
  callbacks?: MutationCallbacks<Awaited<ReturnType<typeof controlPlane.issueCredential>>, { operationId: string; expiresInDays?: number }>,
) {
  const { organizationId, projectId, kind } = useScope();
  const keys = useCredentialChangeKeys(applicationId);
  return useControlPlaneMutation(
    (input: { operationId: string; expiresInDays?: number }) => controlPlane.issueCredential(organizationId, projectId, kind, applicationId, input),
    { invalidates: keys },
    callbacks,
  );
}

export function useRevokeCredential(applicationId: string, callbacks?: MutationCallbacks<unknown, { id: string; reason: string }>) {
  const { organizationId, projectId, kind } = useScope();
  const keys = useCredentialChangeKeys(applicationId);
  return useControlPlaneMutation(
    (input: { id: string; reason: string }) => controlPlane.revokeCredential(organizationId, projectId, kind, applicationId, input.id, input.reason),
    { invalidates: keys },
    callbacks,
  );
}

const workloadBindingsKey = (organizationId: string, projectId: string, kind: EnvironmentKind, applicationId: string) =>
  [...cpKeys.application(organizationId, projectId, kind, applicationId), "workload-bindings"] as const;

export function useWorkloadBindings(applicationId: string) {
  const { organizationId, projectId, kind } = useScope();
  return useQuery({
    queryKey: workloadBindingsKey(organizationId, projectId, kind, applicationId),
    queryFn: () => workloadBindings.list(organizationId, projectId, kind, applicationId),
  });
}

export function useWorkloadAudiences(options: { enabled: boolean }) {
  const { organizationId } = useScope();
  return useQuery({
    queryKey: ["cp", organizationId, "workload-audiences"],
    queryFn: () => workloadBindings.audiences(organizationId),
    enabled: options.enabled,
    staleTime: 5 * 60_000,
  });
}

export function useBindWorkload(applicationId: string, callbacks?: MutationCallbacks<unknown, WorkloadBindingBody>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (body: WorkloadBindingBody) => workloadBindings.bind(organizationId, projectId, kind, applicationId, body),
    { invalidates: () => [workloadBindingsKey(organizationId, projectId, kind, applicationId)] },
    callbacks,
  );
}

export function useRevokeWorkload(applicationId: string, callbacks?: MutationCallbacks<unknown, WorkloadBinding>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (target: WorkloadBinding) => workloadBindings.revoke(organizationId, projectId, kind, applicationId, target.id),
    { invalidates: () => [workloadBindingsKey(organizationId, projectId, kind, applicationId)] },
    callbacks,
  );
}
