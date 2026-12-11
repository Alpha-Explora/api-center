"use client";
import { useQuery } from "@tanstack/react-query";
import { loadRequests } from "../data/diagnostics-repository";

export function useRequestDiagnostics(correlationId: string) {
  return useQuery({
    queryKey: ["request-diagnostics", correlationId],
    queryFn: () => loadRequests(correlationId),
    enabled: Boolean(correlationId),
  });
}
