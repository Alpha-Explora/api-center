"use client";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";

/** What a view does after a change: toasts, closing a sheet. Cache refreshes belong to the hook, not here. */
export type MutationCallbacks<TData, TVariables> = {
  onSuccess?: (data: TData, variables: TVariables) => void;
  onError?: (error: Error, variables: TVariables) => void;
  onSettled?: () => void;
};

type Refresh<TData, TVariables> = {
  /** The queries this change makes stale; each is invalidated with its descendants. */
  invalidates: (data: TData | undefined, variables: TVariables) => readonly QueryKey[];
  /**
   * "settled" also refreshes after a failure, for changes that may have partly applied (a batch that
   * stopped half-way) or whose failure says the cached state is wrong.
   */
  when?: "success" | "settled";
  gcTime?: number;
};

/**
 * A control-plane change and the cache refresh it implies, in one place. Views call the hook a view-model
 * builds with this and pass only their own reactions; they never invalidate queries themselves.
 */
export function useControlPlaneMutation<TData, TVariables = void>(
  mutationFn: (variables: TVariables) => Promise<TData>,
  refresh: Refresh<TData, TVariables>,
  callbacks: MutationCallbacks<TData, TVariables> = {},
) {
  const client = useQueryClient();
  const invalidate = (data: TData | undefined, variables: TVariables) => {
    for (const queryKey of refresh.invalidates(data, variables)) void client.invalidateQueries({ queryKey });
  };
  return useMutation<TData, Error, TVariables>({
    mutationFn,
    onSuccess: (data, variables) => {
      invalidate(data, variables);
      callbacks.onSuccess?.(data, variables);
    },
    onError: (error, variables) => {
      if (refresh.when === "settled") invalidate(undefined, variables);
      callbacks.onError?.(error, variables);
    },
    onSettled: () => callbacks.onSettled?.(),
    ...(refresh.gcTime === undefined ? {} : { gcTime: refresh.gcTime }),
  });
}
