import { isWorkloadIdentityToken } from "./workload-identity";

export type EnvironmentKind = "test" | "live";

export type ResourceStatus = "active" | "suspended" | "archived";

export interface ApplicationIdentity {
  organizationId: string;
  projectId: string;
  environmentId: string;
  environmentKind: EnvironmentKind;
  applicationId: string;
  credentialId: string;
}

export interface AuthorizedCapabilityCall {
  identity: ApplicationIdentity;
  capability: string;
  action: string;
  signedContext: string;
  requestKey: string;
  resourceOwner: ResourceOwner;
  deliverySuppressed?: boolean;
}

export interface ResourceOwner {
  groupId: string;
  projectId: string;
}

export const RUNTIME_CONTEXT_HEADER = "X-APICenter-Context";

export const APPLICATION_CREDENTIAL_PREFIX = "ak_";

export function isApplicationCredential(bearer: string | undefined): boolean {
  return typeof bearer === "string" && bearer.startsWith(APPLICATION_CREDENTIAL_PREFIX);
}

export { isWorkloadIdentityToken };

export function isControlPlaneBearer(bearer: string | undefined): boolean {
  return isApplicationCredential(bearer) || isWorkloadIdentityToken(bearer);
}
