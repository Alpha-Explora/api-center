// Console routes for published APIs: publishing and updating them, the organization's catalogue, and
// the access requests between applications and APIs. Every route resolves a ConsoleActor
// (ConsoleActorGuard) and checks console-access.policy before running a use case.

import { Body, Controller, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ConsoleAccessService } from "./console-access.service";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import {
  APP,
  ENV,
  actorOf,
  applicationIdFrom,
  authorizeEnvironment,
  displayNameSchema,
  onBehalfOfSchema,
  organizationIdSchema,
  parse,
  projectScope,
  resourceIdSchema,
  slugSchema,
} from "./console-request";
import { PublishedApiService } from "./published-api.service";

const apiOperations = z
  .array(
    z
      .object({
        method: z.string().min(3).max(6),
        path: z.string().min(1).max(300),
        action: z.string().min(3).max(64),
        description: z.string().max(300).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(200);

const schemas = {
  publishApi: z
    .object({ slug: slugSchema, name: displayNameSchema, upstreamUrl: z.string().min(8).max(2048), operations: apiOperations, actor: onBehalfOfSchema.optional() })
    .strict(),
  updateApi: z
    .object({
      status: z.enum(["active", "disabled"]).optional(),
      upstreamUrl: z.string().min(8).max(2048).optional(),
      operations: apiOperations.optional(),
      actor: onBehalfOfSchema.optional(),
    })
    .strict(),
  apiGrant: z.object({ apiId: z.string().regex(/^api_[a-z0-9]{24}$/), action: z.string().min(3).max(64), actor: onBehalfOfSchema.optional() }).strict(),
  apiDecision: z
    .object({ approve: z.boolean(), reason: z.string().trim().min(1).max(500).optional(), actor: onBehalfOfSchema.optional() })
    .strict()
    .refine((value) => !(value.approve && value.reason), "reason is only for a rejection"),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsolePublishedApisController {
  constructor(
    private readonly access: ConsoleAccessService,
    private readonly apis: PublishedApiService,
  ) {}

  @Post(`${ENV}/apis`)
  async publishApi(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.publishApi, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.apis.publish(scope, input, actorLabel(actor, input.actor)) };
  }

  @Get(`${ENV}/apis`)
  async listApis(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.apis.listForEnvironment(scope) };
  }

  @Put(`${ENV}/apis/:apiId`)
  async updateApi(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.updateApi, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    const apiId = parse(resourceIdSchema("api"), params.apiId, "apiId");
    return { success: true, data: await this.apis.update(scope, apiId, input, actorLabel(actor, input.actor)) };
  }

  @Get("organizations/:organizationId/apis")
  async apiCatalogue(@Param("organizationId") organizationId: string, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    await this.access.require(actorOf(req), org, "organization.read");
    const [test, live] = await Promise.all([this.apis.catalogue(org, "test"), this.apis.catalogue(org, "live")]);
    return { success: true, data: [...test, ...live] };
  }

  @Post(`${APP}/api-grants`)
  async grantApi(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = parse(schemas.apiGrant, body, "body");
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return {
      success: true,
      data: await this.apis.requestAccess(scope, applicationIdFrom(params), input.apiId, input.action, actorLabel(actor, input.actor)),
    };
  }

  @Get("organizations/:organizationId/projects/:projectId/api-access-requests")
  async listApiAccessRequests(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "project.read", { projectId });
    return { success: true, data: await this.apis.listAccessRequests(organizationId, projectId) };
  }

  @Post("organizations/:organizationId/api-access-requests/:requestId/decision")
  async decideApiAccess(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const requestId = parse(resourceIdSchema("acr"), params.requestId, "requestId");
    const input = parse(schemas.apiDecision, body, "body");
    const actor = actorOf(req);
    const apiProjectId = await this.apis.accessRequestApiProject(org, requestId);
    await this.access.require(actor, org, "project.manage", { projectId: apiProjectId });
    return { success: true, data: await this.apis.decide(org, requestId, input.approve, actorLabel(actor, input.actor), input.reason) };
  }
}
