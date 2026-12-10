// Console routes for plans, usage and quota policies. Every route resolves a ConsoleActor
// (ConsoleActorGuard) and checks console-access.policy before running a use case.

import { Body, Controller, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ConsoleAccessService } from "./console-access.service";
import { canPerform } from "./console-access.policy";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import {
  ENV,
  actorOf,
  authorizeEnvironment,
  onBehalfOfSchema,
  organizationIdSchema,
  parse,
  projectScope,
  resourceIdSchema,
  scopeFrom,
} from "./console-request";
import { FeatureGatedChange } from "./features/feature-gated-change";
import { QuotaService } from "./quota.service";

const quotaLimits = {
  environmentKind: z.enum(["test", "live"]),
  capability: z.string().min(1).max(32).optional(),
  windowSeconds: z.number().int().min(1).max(2_678_400),
  maxRequests: z.number().int().min(1).max(2_000_000_000),
  mode: z.enum(["observe", "enforce"]).default("enforce"),
  actor: onBehalfOfSchema.optional(),
};

const schemas = {
  assignPlan: z.object({ planKey: z.string().min(1).max(32), actor: onBehalfOfSchema.optional() }).strict(),
  quotaPolicy: z.object(quotaLimits).strict(),
  sharedQuotaPolicy: z.object({ projectIds: z.array(z.string().regex(/^prj_[a-z0-9]{24}$/)).min(1).max(500), ...quotaLimits }).strict(),
  policyStatus: z.object({ status: z.enum(["active", "disabled"]), actor: onBehalfOfSchema.optional() }).strict(),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsolePlansController {
  constructor(
    private readonly access: ConsoleAccessService,
    private readonly quotas: QuotaService,
    private readonly gated: FeatureGatedChange,
  ) {}

  @Get("plans")
  plans() {
    return { success: true, data: this.quotas.listPlans() };
  }

  @Get(`${ENV}/plan`)
  async currentPlan(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.quotas.currentPlan(scope) };
  }

  @Put(`${ENV}/plan`)
  async assignPlan(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.assignPlan, body, "body");
    const scope = scopeFrom(params);
    const actor = actorOf(req);
    await this.access.require(actor, scope.organizationId, "project.manage", { projectId: scope.projectId });
    const label = actorLabel(actor, input.actor);
    const upgrade = input.planKey === "pro" || input.planKey === "enterprise";
    const change = { planKey: input.planKey };
    const data = await this.gated.apply(
      { actor, feature: "plan.upgrade", change, scope, label, gated: actor.kind === "member" && upgrade },
      (check) => this.quotas.assignPlan(scope, input.planKey, label, (planKey) => check({ planKey })),
    );
    return { success: true, data };
  }

  @Get(`${ENV}/usage`)
  async usage(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.quotas.usageSummary(scope, new Date(Date.now() - 24 * 60 * 60 * 1000)) };
  }

  @Get("organizations/:organizationId/projects/:projectId/quota-policies")
  async listProjectQuotas(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "project.read", { projectId });
    return { success: true, data: await this.quotas.listPolicies(organizationId, projectId) };
  }

  @Post("organizations/:organizationId/projects/:projectId/quota-policies")
  async createProjectQuota(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.quotaPolicy, body, "body");
    const actor = actorOf(req);
    const access = await this.access.require(actor, organizationId, "project.manage", { projectId });
    const level = canPerform(actor, access, "organization.quotas.manage") ? "organization" : "project";
    return { success: true, data: await this.quotas.createProjectPolicy(organizationId, projectId, input, actorLabel(actor, input.actor), level) };
  }

  @Get("organizations/:organizationId/quota-policies")
  async listQuotas(@Param("organizationId") organizationId: string, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    await this.access.require(actorOf(req), org, "organization.quotas.manage");
    return { success: true, data: await this.quotas.listPolicies(org) };
  }

  @Post("organizations/:organizationId/quota-policies")
  async createSharedQuota(@Param("organizationId") organizationId: string, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const { projectIds, ...input } = parse(schemas.sharedQuotaPolicy, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.quotas.manage");
    return { success: true, data: await this.quotas.createSharedPolicy(org, projectIds, input, actorLabel(actor, input.actor)) };
  }

  @Put("organizations/:organizationId/quota-policies/:policyId/status")
  async setQuotaStatus(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const policyId = parse(resourceIdSchema("qp"), params.policyId, "policyId");
    const input = parse(schemas.policyStatus, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.read");
    const policy = await this.quotas.policyProject(org, policyId);
    if (policy.scope === "project" && policy.projectId && policy.createdLevel !== "organization") {
      await this.access.require(actor, org, "project.manage", { projectId: policy.projectId });
    } else {
      await this.access.require(actor, org, "organization.quotas.manage");
    }
    return { success: true, data: await this.quotas.setPolicyStatus(org, policyId, input.status, actorLabel(actor, input.actor)) };
  }
}
