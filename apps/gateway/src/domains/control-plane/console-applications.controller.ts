// Console routes for what runs in one project environment: capability switches, applications and
// their status, grants, credentials and workload identities. Every route resolves a ConsoleActor
// (ConsoleActorGuard) and checks console-access.policy before running a use case.

import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ControlPlaneAdminService } from "./control-plane-admin.service";
import { ConsoleAccessService } from "./console-access.service";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import {
  APP,
  ENV,
  applicationIdFrom,
  authorizeEnvironment,
  displayNameSchema,
  onBehalfOfSchema,
  parse,
  resourceIdSchema,
  slugSchema,
} from "./console-request";
import { FeatureGatedChange } from "./features/feature-gated-change";
import { parsePageQuery } from "./list-page";
import { WorkloadBindingService } from "./workload-binding.service";

const schemas = {
  setCapability: z.object({ enabled: z.boolean(), actor: onBehalfOfSchema.optional() }).strict(),
  createApplication: z.object({ slug: slugSchema, name: displayNameSchema, actor: onBehalfOfSchema.optional() }).strict(),
  applicationStatus: z.object({ status: z.enum(["active", "suspended"]), actor: onBehalfOfSchema.optional() }).strict(),
  grant: z.object({ capability: z.string().min(1).max(32), action: z.string().min(1).max(64), actor: onBehalfOfSchema.optional() }).strict(),
  issueCredential: z
    .object({ operationId: z.string().uuid(), expiresInDays: z.number().int().min(1).max(365).optional(), actor: onBehalfOfSchema.optional() })
    .strict(),
  revoke: z.object({ reason: z.string().trim().min(1).max(500), actor: onBehalfOfSchema.optional() }).strict(),
  actorOnly: z.object({ actor: onBehalfOfSchema.optional() }).strict(),
  workloadBinding: z
    .object({
      subject: z.string().min(1).max(64),
      audience: z.string().min(1).max(2048),
      description: z.string().max(200).optional(),
      actor: onBehalfOfSchema.optional(),
    })
    .strict(),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsoleApplicationsController {
  constructor(
    private readonly controlPlane: ControlPlaneAdminService,
    private readonly access: ConsoleAccessService,
    private readonly workloads: WorkloadBindingService,
    private readonly gated: FeatureGatedChange,
  ) {}

  @Put(`${ENV}/capabilities/:capability`)
  async setCapability(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.setCapability, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    const label = actorLabel(actor, input.actor);
    // Switching payments on in live is a gated feature; any other switch is not.
    const gated = params.capability === "payments" && scope.environmentKind === "live" && input.enabled;
    const data = await this.gated.apply({ actor, feature: "payments.live", change: {}, scope, label, gated }, (check) =>
      this.controlPlane.setCapability(scope, params.capability, input.enabled, label, gated ? (enabled) => check({ enabled }) : undefined),
    );
    return { success: true, data };
  }

  @Post(`${ENV}/applications`)
  async createApplication(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.createApplication, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.controlPlane.createApplication(scope, input, actorLabel(actor, input.actor)) };
  }

  @Get(`${ENV}/applications`)
  async listApplications(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.controlPlane.listApplications(scope) };
  }

  /** Suspends an application (its keys and workload identities are refused) or resumes it. */
  @Put(`${APP}/status`)
  async setApplicationStatus(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.applicationStatus, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.controlPlane.setApplicationStatus(scope, applicationIdFrom(params), input.status, actorLabel(actor, input.actor)) };
  }

  @Post(`${APP}/grants`)
  async grant(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.grant, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.controlPlane.grant(scope, applicationIdFrom(params), input, actorLabel(actor, input.actor)) };
  }

  @Get(`${APP}/grants`)
  async listGrants(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.controlPlane.listGrants(scope, applicationIdFrom(params)) };
  }

  @Post(`${APP}/grants/:grantId/revoke`)
  async revokeGrant(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.actorOnly, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    const grantId = parse(resourceIdSchema("grt"), params.grantId, "grantId");
    return { success: true, data: await this.controlPlane.revokeGrant(scope, applicationIdFrom(params), grantId, actorLabel(actor, input.actor)) };
  }

  @Post(`${APP}/credentials`)
  async issueCredential(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.issueCredential, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return {
      success: true,
      data: await this.controlPlane.issueCredential(scope, applicationIdFrom(params), input, actorLabel(actor, input.actor)),
    };
  }

  @Get(`${APP}/credentials`)
  async listCredentials(@Param() params: Record<string, string>, @Query() query: unknown, @Req() req: ConsoleRequest) {
    const page = parsePageQuery(query, 2);
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    const { items, nextCursor } = await this.controlPlane.listCredentials(scope, applicationIdFrom(params), page);
    return { success: true, data: items, meta: { nextCursor } };
  }

  @Post(`${APP}/credentials/:credentialId/revoke`)
  async revokeCredential(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.revoke, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    const credentialId = parse(resourceIdSchema("crd"), params.credentialId, "credentialId");
    return {
      success: true,
      data: await this.controlPlane.revokeCredential(scope, applicationIdFrom(params), credentialId, input.reason, actorLabel(actor, input.actor)),
    };
  }

  @Post(`${APP}/workload-bindings`)
  async bindWorkload(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.workloadBinding, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.workloads.bind(scope, applicationIdFrom(params), input, actorLabel(actor, input.actor)) };
  }

  @Get(`${APP}/workload-bindings`)
  async listWorkloads(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.workloads.list(scope, applicationIdFrom(params)) };
  }

  @Post(`${APP}/workload-bindings/:bindingId/revoke`)
  async revokeWorkload(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    const bindingId = parse(resourceIdSchema("wlb"), params.bindingId, "bindingId");
    return { success: true, data: await this.workloads.revoke(scope, applicationIdFrom(params), bindingId, actorLabel(actor)) };
  }
}
