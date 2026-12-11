// Console routes for a project's live environment: provisioning, readiness, activation requests and
// their decisions, activation, and suspending or resuming an environment. Every route resolves a
// ConsoleActor (ConsoleActorGuard) and checks console-access.policy before running a use case.

import { Body, Controller, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { AppError, ValidationError } from "@shared/errors";
import { ConsoleAccessService } from "./console-access.service";
import { hasPlatformAccess } from "./console-access.policy";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import { ENV, actorOf, onBehalfOfSchema, parse, projectScope, scopeFrom } from "./console-request";
import { LiveEnvironmentService } from "./live-environment.service";

const LIVE = "organizations/:organizationId/projects/:projectId/environments/live";

const schemas = {
  actorOnly: z.object({ actor: onBehalfOfSchema.optional() }).strict(),
  activateLive: z.object({ approvalRequestId: z.string().uuid(), actor: onBehalfOfSchema.optional() }).strict(),
  activationRequest: z.object({ reason: z.string().trim().min(1).max(500), actor: onBehalfOfSchema.optional() }).strict(),
  activationDecision: z.object({ reason: z.string().trim().min(1).max(500).optional() }).strict(),
  environmentStatus: z.object({ status: z.enum(["active", "suspended"]), actor: onBehalfOfSchema.optional() }).strict(),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsoleLiveEnvironmentController {
  constructor(
    private readonly access: ConsoleAccessService,
    private readonly live: LiveEnvironmentService,
  ) {}

  @Post(LIVE)
  async provisionLive(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.actorOnly, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    return { success: true, data: await this.live.provision(organizationId, projectId, actorLabel(actor, input.actor)) };
  }

  @Get(`${LIVE}/readiness`)
  async liveReadiness(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "environment.read", { projectId, environmentKind: "live" });
    return { success: true, data: await this.live.readiness(organizationId, projectId) };
  }

  @Get(`${LIVE}/activation-requests`)
  async listActivationRequests(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "environment.read", { projectId, environmentKind: "live" });
    return { success: true, data: await this.live.listActivationRequests(organizationId, projectId) };
  }

  @Post(`${LIVE}/activation-requests`)
  async requestActivation(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.activationRequest, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    return {
      success: true,
      data: await this.live.requestActivation(organizationId, projectId, actorLabel(actor, input.actor), input.reason),
    };
  }

  @Post(`${LIVE}/activation-requests/:approvalRequestId/:decision`)
  async decideActivation(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const decision = parse(z.enum(["approve", "reject"]), params.decision, "decision");
    const approvalRequestId = parse(z.string().uuid(), params.approvalRequestId, "approvalRequestId");
    const input = parse(schemas.activationDecision, body, "body");
    const actor = actorOf(req);
    // A decision needs a named person: the shared platform credential cannot approve its own requests.
    if (actor.kind !== "member") {
      throw new AppError("Approving or rejecting live activation requires a signed-in person", 403, "APPROVER_NOT_A_PERSON");
    }
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    if (decision === "reject" && !input.reason) throw new ValidationError("body.reason is required to reject");
    const data = await this.live.decideActivation(
      organizationId,
      projectId,
      approvalRequestId,
      decision === "approve" ? { approve: true, by: actor.email } : { approve: false, by: actor.email, reason: input.reason! },
    );
    return { success: true, data };
  }

  @Post(`${LIVE}/activate`)
  async activateLive(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.activateLive, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    return {
      success: true,
      data: await this.live.activate(organizationId, projectId, input.approvalRequestId, actorLabel(actor, input.actor)),
    };
  }

  @Put(`${ENV}/status`)
  async setEnvironmentStatus(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const scope = scopeFrom(params);
    const input = parse(schemas.environmentStatus, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, scope.organizationId, "project.manage", { projectId: scope.projectId });
    return {
      success: true,
      data: await this.live.setStatus(scope.organizationId, scope.projectId, scope.environmentKind, input.status, actorLabel(actor, input.actor), {
        platform: hasPlatformAccess(actor),
      }),
    };
  }
}
