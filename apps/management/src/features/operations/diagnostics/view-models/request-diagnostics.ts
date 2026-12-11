"use client";
import { useQuery } from "@tanstack/react-query";
import { loadRequests } from "../data/diagnostics-repository";

/** Unattributed requests with this correlation ID; idle until one is entered. */
export function useRequestDiagnostics(correlationId: string) {
  return useQuery({
    queryKey: ["request-diagnostics", correlationId],
    queryFn: () => loadRequests(correlationId),
    enabled: Boolean(correlationId),
  });
}
