import { Injectable, Optional } from "@nestjs/common";
import { sign } from "node:crypto";
import { ServiceUnavailableError } from "@shared/errors";
import { parseSigningKey, type SigningKey } from "@shared/signing-key";
import type { ApplicationIdentity, ResourceOwner } from "./control-plane.types";

export const RUNTIME_CONTEXT_LIFETIME_SECONDS = 60;
const CONTEXT_TYPE = "apicenter-context+jwt";
const ISSUER = "apicenter-gateway";

export function runtimeAudience(target: string): string {
  return target.startsWith("api:") ? `apicenter-api:${target.slice(4)}` : `apicenter-runtime:${target}`;
}

@Injectable()
export class RuntimeContextSigner {
  private readonly signingKey: SigningKey | undefined;

  constructor(@Optional() env: NodeJS.ProcessEnv = process.env) {
    this.signingKey = parseSigningKey(env.APICENTER_RUNTIME_CONTEXT_SIGNING_KEY);
  }

  sign(input: {
    identity: ApplicationIdentity;
    resourceOwner?: ResourceOwner;
    capability: string;
    action: string;
    requestId: string;
    delivery?: "suppress";
    projectName?: string;
    now?: Date;
  }): string {
    if (!this.signingKey) {
      throw new ServiceUnavailableError("Runtime context signing is not configured");
    }
    const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
    const header = { alg: "EdDSA", typ: CONTEXT_TYPE, kid: this.signingKey.kid };
    const payload = {
      iss: ISSUER,
      aud: runtimeAudience(input.capability),
      iat: issuedAt,
      exp: issuedAt + RUNTIME_CONTEXT_LIFETIME_SECONDS,
      jti: input.requestId,
      org: input.identity.organizationId,
      prj: input.identity.projectId,
      env: input.identity.environmentId,
      env_kind: input.identity.environmentKind,
      app: input.identity.applicationId,
      act: input.action,
      own_grp: input.resourceOwner?.groupId ?? input.identity.organizationId,
      own_prj: input.resourceOwner?.projectId ?? input.identity.projectId,
      ...(input.delivery ? { dlv: input.delivery } : {}),
      ...(input.projectName ? { prj_name: input.projectName } : {}),
    };
    const signingInput = `${encode(header)}.${encode(payload)}`;
    const signature = sign(null, Buffer.from(signingInput, "utf8"), this.signingKey.key);
    return `${signingInput}.${signature.toString("base64url")}`;
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
