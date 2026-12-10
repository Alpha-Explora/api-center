import type { Request } from "express";
import type { ApplicationIdentity } from "../domains/control-plane/control-plane.types";

export const APICENTER_RUNTIME_ENVIRONMENTS = ["test", "live"] as const;
export type ApicenterRuntimeEnvironment = (typeof APICENTER_RUNTIME_ENVIRONMENTS)[number];

export function isApicenterRuntimeEnvironment(value: unknown): value is ApicenterRuntimeEnvironment {
  return typeof value === "string" && APICENTER_RUNTIME_ENVIRONMENTS.includes(value as ApicenterRuntimeEnvironment);
}

export interface AuthenticatedRequest extends Request {
  correlationId?: string;
  diagnosticEnvironment?: ApicenterRuntimeEnvironment;
  caller?: ApplicationIdentity;
}
