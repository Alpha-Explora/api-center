"use client";
import { useQuery } from "@tanstack/react-query";
import { loadDeploymentInfo } from "../data/deployment-repository";

export function useDeploymentInfo() {
  return useQuery({ queryKey: ["console-deployment"], queryFn: loadDeploymentInfo, staleTime: 5 * 60_000 });
}
