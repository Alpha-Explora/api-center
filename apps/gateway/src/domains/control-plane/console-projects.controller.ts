// Console routes for an organization's projects and the capability catalogue. Every route resolves
// a ConsoleActor (ConsoleActorGuard) and checks console-access.policy before running a use case.

import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ControlPlaneAdminService } from "./control-plane-admin.service";
import { ConsoleAccessService } from "./console-access.service";
import { hasPlatformAccess } from "./console-access.policy";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import { actorOf, displayNameSchema, onBehalfOfSchema, organizationIdSchema, parse, projectScope, slugSchema } from "./console-request";
import { parsePageQuery } from "./list-page";

const schemas = {
  createProject: z.object({ slug: slugSchema, name: displayNameSchema, actor: onBehalfOfSchema.optional() }).strict(),
  projectStatus: z.object({ status: z.enum(["active", "archived"]), actor: onBehalfOfSchema.optional() }).strict(),
  renameProject: z.object({ name: z.string().trim().min(1).max(120), actor: onBehalfOfSchema.optional() }).strict(),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsoleProjectsController {
  constructor(
    private readonly controlPlane: ControlPlaneAdminService,
    private readonly access: ConsoleAccessService,
  ) {}

  @Get("capabilities")
  capabilities() {
    return { success: true, data: this.controlPlane.listCapabilities() };
  }

  @Post("organizations/:organizationId/projects")
  async createProject(@Param("organizationId") organizationId: string, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const input = parse(schemas.createProject, body, "body");
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "project.create");
    // A new project has no project roles, so only an organization owner or admin already
    // administers it. Anyone else who creates one becomes its admin, in the same transaction.
    const organizationAdmin = access.organizationRole === "owner" || access.organizationRole === "admin";
    const creatorAdmin = actor.kind === "member" && !hasPlatformAccess(actor) && !organizationAdmin ? actor.email : undefined;
    const project = await this.controlPlane.createProject(org, input, actorLabel(actor, input.actor), { creatorAdmin });
    return { success: true, data: project };
  }

  @Get("organizations/:organizationId/projects")
  async listProjects(@Param("organizationId") organizationId: string, @Query() query: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const page = parsePageQuery(query, 2);
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "organization.read");
    // Organization owners and admins, and the platform, see every project; others see those they have a role on.
    const everyProject = hasPlatformAccess(actor) || access.organizationRole === "owner" || access.organizationRole === "admin";
    const { items, nextCursor } = await this.controlPlane.listProjects(org, page, everyProject ? undefined : [...access.projectRoles.keys()]);
    return { success: true, data: items, meta: { nextCursor } };
  }

  @Get("organizations/:organizationId/projects/:projectId")
  async getProject(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "project.read", { projectId });
    return { success: true, data: await this.controlPlane.getProject(organizationId, projectId) };
  }

  /** Renames a project. */
  @Put("organizations/:organizationId/projects/:projectId")
  async renameProject(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.renameProject, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    return { success: true, data: await this.controlPlane.renameProject(organizationId, projectId, input.name, actorLabel(actor, input.actor)) };
  }

  /** Archives a project (every request refused, nothing deleted) or restores it. */
  @Put("organizations/:organizationId/projects/:projectId/status")
  async setProjectStatus(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.projectStatus, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    return { success: true, data: await this.controlPlane.setProjectStatus(organizationId, projectId, input.status, actorLabel(actor, input.actor)) };
  }
}
