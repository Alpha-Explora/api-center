"use client";
import { useQuery } from "@tanstack/react-query";
import { controlPlane } from "../data/control-plane-repository";
import { cpKeys } from "./query-keys";

/** The capability catalog and the plans change only with a gateway release, so they stay fresh for 5 minutes. */
const CATALOG_STALE_MS = 5 * 60_000;

/** Every capability and its actions. */
export function useCapabilityCatalog() {
  return useQuery({ queryKey: cpKeys.catalog, queryFn: controlPlane.capabilities, staleTime: CATALOG_STALE_MS });
}

/** The quota plans a project environment can be on. */
export function usePlans() {
  return useQuery({ queryKey: cpKeys.plans, queryFn: controlPlane.plans, staleTime: CATALOG_STALE_MS });
}
