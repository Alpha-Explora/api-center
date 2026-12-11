"use client";
import { useQuery } from "@tanstack/react-query";
import { eventDestinations } from "../data/event-destinations";
import type { EnvironmentKind } from "../model/control-plane";
import type { CreatedWebhook, EventDestination, WebhookBody } from "../model/event-destinations";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

export const eventDestinationsKey = (organizationId: string, projectId: string, kind: EnvironmentKind) =>
  [...cpKeys.environment(organizationId, projectId, kind), "event-destinations"] as const;

/** The current environment's event destinations, shared by the Webhooks page and the application tab. */
export function useEventDestinations() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return useQuery({
    queryKey: eventDestinationsKey(organizationId, project.id, kind),
    queryFn: () => eventDestinations.list({ organizationId, projectId: project.id, kind }),
  });
}

/** Whether payments is enabled here; the gateway refuses destinations otherwise (CAPABILITY_NOT_ENABLED). */
export function usePaymentsEnabled() {
  const { environment } = useProjectEnvironment();
  return Boolean(environment?.capabilities.some((entry) => entry.capability === "payments" && entry.status === "enabled"));
}

/** The event types a webhook can choose from; the catalogue changes only with a gateway release. */
export function useEventTypeCatalogue() {
  const { organizationId } = useProjectEnvironment();
  return useQuery({
    queryKey: ["cp", organizationId, "event-types"],
    queryFn: () => eventDestinations.eventTypes(organizationId),
    staleTime: 10 * 60_000,
  });
}

/** The current environment's scope and the destinations list every change below refreshes. */
function useDestinationScope() {
  const { organizationId, project, kind } = useProjectEnvironment();
  const scope = { organizationId, projectId: project.id, kind };
  return { scope, refresh: () => [eventDestinationsKey(organizationId, project.id, kind)] };
}

/**
 * Creates a signed webhook. The list refreshes even after a failure: the gateway may have stored a
 * destination whose provisioning failed.
 */
export function useCreateWebhook(callbacks?: MutationCallbacks<CreatedWebhook, WebhookBody>) {
  const { scope, refresh } = useDestinationScope();
  return useControlPlaneMutation((body: WebhookBody) => eventDestinations.createWebhook(scope, body), { invalidates: refresh, when: "settled" }, callbacks);
}

export function useRotateWebhookSecret(callbacks?: MutationCallbacks<Awaited<ReturnType<typeof eventDestinations.rotateSecret>>, EventDestination>) {
  const { scope, refresh } = useDestinationScope();
  return useControlPlaneMutation((destination: EventDestination) => eventDestinations.rotateSecret(scope, destination.id), { invalidates: refresh }, callbacks);
}

export function useDisableDestination(callbacks?: MutationCallbacks<EventDestination, EventDestination>) {
  const { scope, refresh } = useDestinationScope();
  return useControlPlaneMutation((destination: EventDestination) => eventDestinations.disable(scope, destination.id), { invalidates: refresh }, callbacks);
}

/** Replaces a webhook's event-type filter; an empty list delivers every type. */
export function useSetEventTypes(destinationId: string, callbacks?: MutationCallbacks<EventDestination, string[]>) {
  const { scope, refresh } = useDestinationScope();
  return useControlPlaneMutation((eventTypes: string[]) => eventDestinations.setEventTypes(scope, destinationId, eventTypes), { invalidates: refresh }, callbacks);
}
