"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { lifecycle } from "../data/lifecycle";
import { members as memberRoutes } from "../data/members";
import type { ProjectRole } from "../model/access";
import type { MemberChange } from "../model/organizations";
import type { Team } from "../model/control-plane";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { usePagedList } from "./paged-list";
import { cpKeys } from "./query-keys";

/** Every member of the organization, for pickers. The People page reads them a page at a time instead. */
export function useMembersQuery(organizationId: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: cpKeys.members(organizationId ?? "none"),
    queryFn: () => controlPlane.members(organizationId as string),
    enabled: Boolean(organizationId) && (options.enabled ?? true),
  });
}

/** The organization's teams and their members. */
export function useTeamsQuery(organizationId: string | undefined) {
  return useQuery({
    queryKey: cpKeys.teams(organizationId ?? "none"),
    queryFn: () => controlPlane.teams(organizationId as string),
    enabled: Boolean(organizationId),
  });
}

/** Keys a change to membership makes stale: members (every page), teams, and the person's own roles. */
export function membershipChangeKeys(organizationId: string) {
  return [cpKeys.members(organizationId), cpKeys.teams(organizationId), cpKeys.me(organizationId)] as const;
}

/** The People page's member list, a page at a time; idle until the organization is known. */
export function usePagedMembers(organizationId: string | undefined) {
  return usePagedList(cpKeys.members(organizationId ?? "none"), (cursor) => controlPlane.membersPage(organizationId as string, cursor), {
    enabled: Boolean(organizationId),
  });
}

// Every membership change below refreshes members, teams and the signed-in person's own roles.

export function useSetMemberRole(organizationId: string, callbacks?: MutationCallbacks<unknown, { email: string; role: string }>) {
  return useControlPlaneMutation(
    (input: { email: string; role: string }) => controlPlane.setMember(organizationId, input.email, input.role),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}

export type NewMember = { email: string; role: string; projects: { projectId: string; role: ProjectRole }[] };

/** Adds a member, with project roles in the same step; the projects given roles refresh too. */
export function useAddMember(organizationId: string, callbacks?: MutationCallbacks<MemberChange, NewMember>) {
  return useControlPlaneMutation(
    (input: NewMember) => memberRoutes.set(organizationId, input.email, input.role, input.projects),
    { invalidates: (_, input) => [...membershipChangeKeys(organizationId), ...input.projects.map((entry) => cpKeys.project(organizationId, entry.projectId))] },
    callbacks,
  );
}

export function useResendInvite(organizationId: string, callbacks?: MutationCallbacks<MemberChange, string>) {
  return useControlPlaneMutation(
    (email: string) => memberRoutes.resendInvite(organizationId, email),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}

export function useSetMemberStatus(organizationId: string, callbacks?: MutationCallbacks<unknown, { email: string; status: "active" | "suspended" }>) {
  return useControlPlaneMutation(
    (input: { email: string; status: "active" | "suspended" }) => memberRoutes.setStatus(organizationId, input.email, input.status),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}

export function useRemoveMember(organizationId: string, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (email: string) => controlPlane.removeMember(organizationId, email),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}

export function useCreateTeam(organizationId: string, callbacks?: MutationCallbacks<Team, { name: string; slug: string }>) {
  return useControlPlaneMutation(
    (input: { name: string; slug: string }) => controlPlane.createTeam(organizationId, input),
    { invalidates: () => [cpKeys.teams(organizationId)] },
    callbacks,
  );
}

/** Deleting a team removes the project roles it held, so the person's own roles refresh too. */
export function useDeleteTeam(organizationId: string, teamId: string, callbacks?: MutationCallbacks<unknown, void>) {
  return useControlPlaneMutation(() => lifecycle.deleteTeam(organizationId, teamId), { invalidates: () => membershipChangeKeys(organizationId) }, callbacks);
}

export function useAddTeamMember(organizationId: string, teamId: string, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (email: string) => controlPlane.addTeamMember(organizationId, teamId, email),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}

export function useRemoveTeamMember(organizationId: string, teamId: string, callbacks?: MutationCallbacks<unknown, string>) {
  return useControlPlaneMutation(
    (email: string) => controlPlane.removeTeamMember(organizationId, teamId, email),
    { invalidates: () => membershipChangeKeys(organizationId) },
    callbacks,
  );
}
