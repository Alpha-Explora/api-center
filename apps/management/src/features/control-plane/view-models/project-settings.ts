"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { lifecycle } from "../data/lifecycle";
import { projectSettings, type TestRecipient } from "../data/project-settings";
import type { ProjectRole } from "../model/access";
import type { EnvironmentKind } from "../model/control-plane";
import type { ProjectRoleAssignment, ProjectRoleInput } from "../model/project-roles";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { projectChangeKeys } from "./projects";
import { cpKeys } from "./query-keys";

// The Project settings page: the project's name and status, its environments' status, its roles and its
// test recipients. Every change here refreshes the project and the project list, which show all of these.

type Project = { organizationId: string; projectId: string };

export function useRenameProject({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (name: string) => controlPlane.renameProject(organizationId, projectId, name),
    { invalidates: () => projectChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

/** Archives or restores the project. */
export function useSetProjectStatus({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, "active" | "archived">) {
  return useControlPlaneMutation(
    (status: "active" | "archived") => lifecycle.setProjectStatus(organizationId, projectId, status),
    { invalidates: () => projectChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

type EnvironmentStatusChange = { kind: EnvironmentKind; status: "active" | "suspended" };

export function useSetEnvironmentStatus({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, EnvironmentStatusChange>) {
  return useControlPlaneMutation(
    (input: EnvironmentStatusChange) => projectSettings.setEnvironmentStatus(organizationId, projectId, input.kind, input.status),
    { invalidates: () => projectChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

// ── Roles ───────────────────────────────────────────────────────────────────

const rolesKey = (organizationId: string, projectId: string) => [...cpKeys.project(organizationId, projectId), "roles"] as const;
/** A role change can change the signed-in person's own access, so their roles refresh too. */
const roleChangeKeys = (organizationId: string, projectId: string) => [rolesKey(organizationId, projectId), cpKeys.me(organizationId)];

export function useProjectRoles({ organizationId, projectId }: Project) {
  return useQuery({ queryKey: rolesKey(organizationId, projectId), queryFn: () => projectSettings.roles(organizationId, projectId) });
}

/** Adds a role, or changes an existing one, for a member or a team. */
export function useSetProjectRole({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, ProjectRoleInput>) {
  return useControlPlaneMutation(
    (input: ProjectRoleInput) => projectSettings.setRole(organizationId, projectId, input),
    { invalidates: () => roleChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

export type ProjectRoleChange = { assignment: ProjectRoleAssignment; role: ProjectRole };

/** Changes the role of an existing assignment, keeping who it is for. */
export function useChangeProjectRole({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, ProjectRoleChange>) {
  return useControlPlaneMutation(
    ({ assignment, role }: ProjectRoleChange) =>
      projectSettings.setRole(
        organizationId,
        projectId,
        assignment.memberEmail ? { memberEmail: assignment.memberEmail, role } : { teamId: assignment.teamId as string, role },
      ),
    { invalidates: () => roleChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

export function useRemoveProjectRole({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, ProjectRoleAssignment>) {
  return useControlPlaneMutation(
    (assignment: ProjectRoleAssignment) => projectSettings.removeRole(organizationId, projectId, assignment.id),
    { invalidates: () => roleChangeKeys(organizationId, projectId) },
    callbacks,
  );
}

// ── Test recipients ─────────────────────────────────────────────────────────

export function useTestRecipients({ organizationId, projectId }: Project) {
  return useQuery({ queryKey: cpKeys.testRecipients(organizationId, projectId), queryFn: () => projectSettings.testRecipients(organizationId, projectId) });
}

export function useAddTestRecipient({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<TestRecipient, string>) {
  return useControlPlaneMutation(
    (recipient: string) => projectSettings.addTestRecipient(organizationId, projectId, recipient),
    { invalidates: () => [cpKeys.testRecipients(organizationId, projectId)] },
    callbacks,
  );
}

export function useRemoveTestRecipient({ organizationId, projectId }: Project, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (recipient: string) => projectSettings.removeTestRecipient(organizationId, projectId, recipient),
    { invalidates: () => [cpKeys.testRecipients(organizationId, projectId)] },
    callbacks,
  );
}
