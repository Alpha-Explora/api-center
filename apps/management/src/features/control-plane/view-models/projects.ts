"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { usePagedList } from "./paged-list";
import { cpKeys } from "./query-keys";

// Project reads shared by the shell, the project pages and the pickers. Each query is defined once here, so
// every screen reads the same cache entry with the same freshness (the QueryClient default of 30 seconds).

/** One project with its environments; idle until both IDs are known. */
export function useProjectQuery(organizationId: string | undefined, projectId: string | undefined) {
  return useQuery({
    queryKey: cpKeys.project(organizationId ?? "none", projectId ?? "none"),
    queryFn: () => controlPlane.project(organizationId as string, projectId as string),
    enabled: Boolean(organizationId && projectId),
  });
}

/** Every project the person can see in the organization, for pickers and navigation. */
export function useProjectsQuery(organizationId: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: cpKeys.projects(organizationId ?? "none"),
    queryFn: () => controlPlane.listProjects(organizationId as string),
    enabled: Boolean(organizationId) && (options.enabled ?? true),
  });
}

/** Keys a change to a project makes stale: the project (and everything under it) and the project list. */
export function projectChangeKeys(organizationId: string, projectId: string) {
  return [cpKeys.project(organizationId, projectId), cpKeys.projects(organizationId)] as const;
}

/** The Projects page's list, a page at a time; idle until the organization is known. */
export function usePagedProjects(organizationId: string | undefined) {
  return usePagedList(cpKeys.projects(organizationId ?? "none"), (cursor) => controlPlane.projectsPage(organizationId as string, cursor), {
    enabled: Boolean(organizationId),
  });
}

/** Creates a project with its test environment. The creator becomes its admin, so their own roles refresh. */
export function useCreateProject(organizationId: string, callbacks?: MutationCallbacks<Awaited<ReturnType<typeof controlPlane.createProject>>, { name: string; slug: string }>) {
  return useControlPlaneMutation(
    (input: { name: string; slug: string }) => controlPlane.createProject(organizationId, input),
    { invalidates: () => [cpKeys.projects(organizationId), cpKeys.me(organizationId)] },
    callbacks,
  );
}
