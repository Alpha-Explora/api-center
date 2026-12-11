"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { cpKeys } from "./query-keys";

const CATALOG_STALE_MS = 5 * 60_000;

export function useCapabilityCatalog() {
  return useQuery({ queryKey: cpKeys.catalog, queryFn: controlPlane.capabilities, staleTime: CATALOG_STALE_MS });
}

export function usePlans() {
  return useQuery({ queryKey: cpKeys.plans, queryFn: controlPlane.plans, staleTime: CATALOG_STALE_MS });
}
