"use client";
import { useQuery } from "@tanstack/react-query";
import { loadDeploymentInfo } from "../data/deployment-repository";

/** This console deployment's gateway settings; the route answers platform operators only. */
export function useDeploymentInfo() {
  return useQuery({ queryKey: ["console-deployment"], queryFn: loadDeploymentInfo, staleTime: 5 * 60_000 });
}
