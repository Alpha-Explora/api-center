"use client";
import { useQuery } from "@tanstack/react-query";
import { webhookDeliveries } from "../data/webhook-deliveries";
import type { EnvironmentKind } from "../model/control-plane";
import { shouldPollForTestEvent, type SentTestEvent } from "../model/webhook-deliveries";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { cpKeys } from "./query-keys";

export const webhookDeliveriesKey = (organizationId: string, projectId: string, kind: EnvironmentKind, destinationId: string) =>
  [...cpKeys.environment(organizationId, projectId, kind), "event-destinations", destinationId, "deliveries"] as const;

export function useWebhookDeliveries(
  scope: { organizationId: string; projectId: string; kind: EnvironmentKind },
  destinationId: string,
  followEventId: string | null,
) {
  return useQuery({
    queryKey: webhookDeliveriesKey(scope.organizationId, scope.projectId, scope.kind, destinationId),
    queryFn: () => webhookDeliveries.list(scope, destinationId),
    refetchInterval: (query) => (shouldPollForTestEvent(followEventId, query.state.data ?? []) ? 3_000 : false),
  });
}

export function useSendTestEvent(
  scope: { organizationId: string; projectId: string; kind: EnvironmentKind },
  destinationId: string,
  callbacks?: MutationCallbacks<SentTestEvent, void>,
) {
  return useControlPlaneMutation(
    () => webhookDeliveries.sendTestEvent(scope, destinationId),
    { invalidates: () => [webhookDeliveriesKey(scope.organizationId, scope.projectId, scope.kind, destinationId)] },
    callbacks,
  );
}
