"use client";
import { useCallback, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { getManagementSession } from "@/lib/api-center-client";
import { controlPlane } from "../data/control-plane-repository";
import { organizationsAdmin } from "../data/organizations";
import { accessFrom, type Access } from "../model/access";
import { cpKeys } from "./query-keys";

const STORAGE_KEY = "apicenter.controlPlane.organizationId";
const CHANGE_EVENT = "apicenter:organization-change";

function readStored(): string | undefined {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** Platform operators can open organizations they are not members of; only the ID is known then. */
function unnamed(id: string) {
  return `Organization ${id.slice(0, 8)}`;
}

export type OrganizationOption = { id: string; name: string; slug?: string };

/**
 * The organization every workspace screen acts on: a remembered choice while the session may still act on
 * it, else the first membership. Platform operators without memberships name one by ID.
 */
export function useOrganization() {
  const session = useQuery({ queryKey: cpKeys.session, queryFn: getManagementSession, staleTime: 60_000 });
  const chosen = useSyncExternalStore(subscribe, readStored, () => undefined);
  const memberships = session.data?.organizationIds ?? [];
  const platformAdmin = session.data?.platformAdmin ?? false;
  const known = session.data?.organizations ?? [];
  // The sign-in lookup is cached for a minute, so platform operators also read the organization list directly:
  // an organization they just created appears in the switcher at once.
  const listed = useQuery({
    queryKey: cpKeys.organizations,
    queryFn: organizationsAdmin.list,
    enabled: platformAdmin,
    staleTime: 60_000,
  });
  // Members default to their first membership; platform operators to the first organization they can see.
  const fallback = memberships[0] ?? (platformAdmin ? known[0]?.id : undefined);
  const organizationId = chosen && (memberships.includes(chosen) || platformAdmin) ? chosen : fallback;
  const organizations: OrganizationOption[] = known.map((entry) => ({ id: entry.id, name: entry.name, slug: entry.slug }));
  for (const entry of listed.data ?? []) {
    if (entry.status === "active" && !organizations.some((option) => option.id === entry.id)) {
      organizations.push({ id: entry.id, name: entry.name, slug: entry.slug });
    }
  }
  for (const id of memberships) if (!organizations.some((entry) => entry.id === id)) organizations.push({ id, name: unnamed(id) });
  if (organizationId && !organizations.some((entry) => entry.id === organizationId)) organizations.push({ id: organizationId, name: unnamed(organizationId) });

  const setOrganizationId = useCallback((value: string) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // Remembering the choice is a convenience only.
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  return {
    organizationId: session.data ? organizationId : undefined,
    organization: organizations.find((entry) => entry.id === organizationId),
    setOrganizationId,
    organizations,
    platformAdmin,
    session: session.data,
    loading: session.isLoading,
  };
}

/** The signed-in person's own record in the organization: their organization role and project roles. */
export function useMe(organizationId: string | undefined) {
  return useQuery({
    queryKey: cpKeys.me(organizationId ?? "none"),
    queryFn: () => controlPlane.me(organizationId as string),
    enabled: Boolean(organizationId),
    staleTime: 60_000,
  });
}

/**
 * What the signed-in person may do in the organization. `access` is undefined until their roles are known:
 * while they load (`loading`), when loading them failed (`error`), and when no organization is chosen.
 * Unknown is never read as "no role", so a failed lookup shows an error instead of a console where every
 * control is disabled with a "needs the admin role" reason.
 */
export function useAccess(organizationId: string | undefined): { access: Access | undefined; loading: boolean; error: Error | null } {
  const me = useMe(organizationId);
  return {
    access: me.data ? accessFrom(me.data) : undefined,
    loading: Boolean(organizationId) && me.isPending && !me.error,
    error: me.error,
  };
}
