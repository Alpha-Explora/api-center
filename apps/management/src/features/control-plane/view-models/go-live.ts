"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import type { ActivationRequest } from "../model/control-plane";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

// Setting up live: provision, readiness, a second admin's approval, activation.

function useScope() {
  const { organizationId, project } = useProjectEnvironment();
  return { organizationId, projectId: project.id };
}

/** Creates the live environment; the project and the approvals queue change. */
export function useProvisionLive(callbacks?: MutationCallbacks<unknown, void>) {
  const { organizationId, projectId } = useScope();
  return useControlPlaneMutation(
    () => controlPlane.provisionLive(organizationId, projectId),
    { invalidates: () => [cpKeys.project(organizationId, projectId), cpKeys.approvalsRoot] },
    callbacks,
  );
}

export function useLiveReadiness() {
  const { organizationId, projectId } = useScope();
  return useQuery({ queryKey: cpKeys.liveReadiness(organizationId, projectId), queryFn: () => controlPlane.liveReadiness(organizationId, projectId) });
}

export function useActivationRequests() {
  const { organizationId, projectId } = useScope();
  return useQuery({ queryKey: cpKeys.activationRequests(organizationId, projectId), queryFn: () => controlPlane.activationRequests(organizationId, projectId) });
}

/**
 * Shows the server's answer at once: a refetch can fail while the gateway is busy, and an old "Waiting for
 * approval" with live buttons would invite a second click.
 */
function useStoreActivationRequest() {
  const { organizationId, projectId } = useScope();
  const client = useQueryClient();
  return (saved: ActivationRequest) =>
    client.setQueryData<ActivationRequest[]>(cpKeys.activationRequests(organizationId, projectId), (current) =>
      current?.some((entry) => entry.id === saved.id) ? current.map((entry) => (entry.id === saved.id ? saved : entry)) : [saved, ...(current ?? [])],
    );
}

function withStore<TVariables>(store: (saved: ActivationRequest) => void, callbacks?: MutationCallbacks<ActivationRequest, TVariables>): MutationCallbacks<ActivationRequest, TVariables> {
  return {
    ...callbacks,
    onSuccess: (saved, variables) => {
      store(saved);
      callbacks?.onSuccess?.(saved, variables);
    },
  };
}

export function useRequestActivation(callbacks?: MutationCallbacks<ActivationRequest, string>) {
  const { organizationId, projectId } = useScope();
  const store = useStoreActivationRequest();
  return useControlPlaneMutation(
    (reason: string) => controlPlane.requestActivation(organizationId, projectId, reason),
    { invalidates: () => [cpKeys.activationRequests(organizationId, projectId), cpKeys.approvalsRoot] },
    withStore(store, callbacks),
  );
}

type Decision = { id: string; decision: "approve" | "reject"; reason?: string };

/** Approves or rejects; refreshed after a failure too, since a 409 means someone already decided it. */
export function useDecideActivation(callbacks?: MutationCallbacks<ActivationRequest, Decision>) {
  const { organizationId, projectId } = useScope();
  const store = useStoreActivationRequest();
  return useControlPlaneMutation(
    (input: Decision) => controlPlane.decideActivation(organizationId, projectId, input.id, input.decision, input.reason),
    { invalidates: () => [cpKeys.activationRequests(organizationId, projectId), cpKeys.approvalsRoot], when: "settled" },
    withStore(store, callbacks),
  );
}

/** Activates live: the environment's status changes, so everything about the project is refreshed. */
export function useActivateLive(callbacks?: MutationCallbacks<unknown, string>) {
  const { organizationId, projectId } = useScope();
  return useControlPlaneMutation(
    (approvalRequestId: string) => controlPlane.activateLive(organizationId, projectId, approvalRequestId),
    { invalidates: () => [cpKeys.project(organizationId, projectId), cpKeys.approvalsRoot] },
    callbacks,
  );
}
