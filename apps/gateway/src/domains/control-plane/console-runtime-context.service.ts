import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "@database/prisma.service";
import { NotFoundError } from "@shared/errors";
import { RuntimeContextSigner } from "./runtime-context.signer";
import { withTenant } from "./tenant-transaction";
import type { EnvironmentKind, ResourceOwner } from "./control-plane.types";

export const CONSOLE_APPLICATION_ID = "console";

export interface ConsoleRuntimeContext {
  signedContext: string;
  resourceOwner: ResourceOwner;
  requestId: string;
}

@Injectable()
export class ConsoleRuntimeContextService {
  constructor(private readonly prisma: PrismaService, private readonly signer: RuntimeContextSigner) {}

  signPlatform(environmentKind: EnvironmentKind, action: string): ConsoleRuntimeContext {
    const requestId = randomUUID();
    const resourceOwner = { groupId: "platform", projectId: "platform" };
    const signedContext = this.signer.sign({
      identity: {
        organizationId: resourceOwner.groupId, projectId: resourceOwner.projectId, environmentKind,
        environmentId: `platform-${environmentKind}`, applicationId: "platform-console", credentialId: "platform-console",
      },
      resourceOwner, capability: "payments", action, requestId,
    });
    return { signedContext, resourceOwner, requestId };
  }

  async sign(input: { organizationId: string; projectId: string; environmentKind: EnvironmentKind; capability: string; action: string }):
    Promise<ConsoleRuntimeContext> {
    const environment = await withTenant(this.prisma, { organizationId: input.organizationId }, (db) =>
      db.cpEnvironment.findFirst({
        where: { organizationId: input.organizationId, projectId: input.projectId, kind: input.environmentKind },
        select: { id: true },
      }),
    );
    if (!environment) throw new NotFoundError(`Environment '${input.environmentKind}' was not found`);
    const resourceOwner: ResourceOwner = { groupId: input.organizationId, projectId: input.projectId };
    const requestId = randomUUID();
    const signedContext = this.signer.sign({
      identity: {
        organizationId: input.organizationId,
        projectId: input.projectId,
        environmentId: environment.id,
        environmentKind: input.environmentKind,
        applicationId: CONSOLE_APPLICATION_ID,
        credentialId: CONSOLE_APPLICATION_ID,
      },
      resourceOwner,
      capability: input.capability,
      action: input.action,
      requestId,
    });
    return { signedContext, resourceOwner, requestId };
  }
}
