"use client";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { organizationsAdmin } from "../data/organizations";
import type { createdOrganizationSchema, organizationSchema } from "../model/organizations";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { cpKeys } from "./query-keys";

// Organizations as a whole. The session lists the organizations the person can switch to, so every
// change here refreshes it with the organization list.

type Organization = z.infer<typeof organizationSchema>;
export type CreatedOrganization = z.infer<typeof createdOrganizationSchema>;

const organizationChangeKeys = () => [cpKeys.organizations, cpKeys.session];

/** Every organization; platform operators only. */
export function useOrganizationsList() {
  return useQuery({ queryKey: cpKeys.organizations, queryFn: organizationsAdmin.list });
}

export function useCreateOrganization(callbacks?: MutationCallbacks<CreatedOrganization, { name: string; slug: string; ownerEmail?: string }>) {
  return useControlPlaneMutation(
    (input: { name: string; slug: string; ownerEmail?: string }) => organizationsAdmin.create(input),
    { invalidates: organizationChangeKeys },
    callbacks,
  );
}

/** A platform operator's rename: name and slug. */
export function useRenameOrganization(organizationId: string, callbacks?: MutationCallbacks<Organization, { name: string; slug: string }>) {
  return useControlPlaneMutation(
    (input: { name: string; slug: string }) => organizationsAdmin.rename(organizationId, input),
    { invalidates: organizationChangeKeys },
    callbacks,
  );
}

/** An owner's rename: the name only, since the slug appears in copied identifiers. */
export function useRenameOrganizationName(organizationId: string, callbacks?: MutationCallbacks<Organization, string>) {
  return useControlPlaneMutation((name: string) => organizationsAdmin.renameName(organizationId, name), { invalidates: organizationChangeKeys }, callbacks);
}

export function useSetOrganizationStatus(callbacks?: MutationCallbacks<Organization, { organizationId: string; status: "active" | "suspended" }>) {
  return useControlPlaneMutation(
    (input: { organizationId: string; status: "active" | "suspended" }) => organizationsAdmin.setStatus(input.organizationId, input.status),
    { invalidates: organizationChangeKeys },
    callbacks,
  );
}
