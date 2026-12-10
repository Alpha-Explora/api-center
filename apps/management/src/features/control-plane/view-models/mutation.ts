"use client";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";

export type MutationCallbacks<TData, TVariables> = {
  onSuccess?: (data: TData, variables: TVariables) => void;
  onError?: (error: Error, variables: TVariables) => void;
  onSettled?: () => void;
};

type Refresh<TData, TVariables> = {
  invalidates: (data: TData | undefined, variables: TVariables) => readonly QueryKey[];
  when?: "success" | "settled";
  gcTime?: number;
};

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
