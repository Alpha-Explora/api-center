"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { usePagedList } from "./paged-list";
import { cpKeys } from "./query-keys";

export function useProjectQuery(organizationId: string | undefined, projectId: string | undefined) {
  return useQuery({
    queryKey: cpKeys.project(organizationId ?? "none", projectId ?? "none"),
    queryFn: () => controlPlane.project(organizationId as string, projectId as string),
    enabled: Boolean(organizationId && projectId),
  });
}

export function useProjectsQuery(organizationId: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: cpKeys.projects(organizationId ?? "none"),
    queryFn: () => controlPlane.listProjects(organizationId as string),
    enabled: Boolean(organizationId) && (options.enabled ?? true),
  });
}

export function projectChangeKeys(organizationId: string, projectId: string) {
  return [cpKeys.project(organizationId, projectId), cpKeys.projects(organizationId)] as const;
}

export function usePagedProjects(organizationId: string | undefined) {
  return usePagedList(cpKeys.projects(organizationId ?? "none"), (cursor) => controlPlane.projectsPage(organizationId as string, cursor), {
    enabled: Boolean(organizationId),
  });
}

export function useCreateProject(organizationId: string, callbacks?: MutationCallbacks<Awaited<ReturnType<typeof controlPlane.createProject>>, { name: string; slug: string }>) {
  return useControlPlaneMutation(
    (input: { name: string; slug: string }) => controlPlane.createProject(organizationId, input),
    { invalidates: () => [cpKeys.projects(organizationId), cpKeys.me(organizationId)] },
    callbacks,
  );
}
