// Console routes for an organization's people: memberships, members and their invites, teams and
// project roles. Every route resolves a ConsoleActor (ConsoleActorGuard) and checks
// console-access.policy before it changes anything. The management console forwards the signed-in
// member's Google ID token so their roles apply; a platform caller without a user token acts as the
// platform.

import { Body, Controller, Delete, Get, Optional, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { ForbiddenError, ValidationError } from "@shared/errors";
import { ConsoleAccessService } from "./console-access.service";
import { canPerform, hasPlatformAccess, type ConsoleActor } from "./console-access.policy";
import { ConsoleActorGuard, actorLabel, type ConsoleRequest } from "./console-actor.guard";
import {
  actorOf,
  displayNameSchema,
  emailSchema,
  onBehalfOfSchema,
  organizationIdSchema,
  parse,
  projectScope,
  resourceIdSchema,
  slugSchema,
} from "./console-request";
import { parsePageQuery } from "./list-page";
import { MemberInviteService } from "./member-invite.service";
import { OrganizationPeopleService } from "./organization-people.service";

const projectIdSchema = z.string().regex(/^prj_[a-z0-9]{24}$/);

const schemas = {
  setMember: z
    .object({
      role: z.enum(["owner", "admin", "developer", "viewer"]),
      /** Project roles to give in the same step, so a new member's invite says what they get. */
      projects: z
        .array(z.object({ projectId: projectIdSchema, role: z.enum(["admin", "developer", "viewer"]) }).strict())
        .max(50)
        .optional(),
      actor: onBehalfOfSchema.optional(),
    })
    .strict(),
  memberStatus: z.object({ status: z.enum(["active", "suspended"]), actor: onBehalfOfSchema.optional() }).strict(),
  createTeam: z.object({ slug: slugSchema, name: displayNameSchema, actor: onBehalfOfSchema.optional() }).strict(),
  setProjectRole: z
    .object({
      memberEmail: emailSchema.optional(),
      teamId: z.string().regex(/^tm_[a-z0-9]{24}$/).optional(),
      role: z.enum(["admin", "developer", "viewer"]),
      actor: onBehalfOfSchema.optional(),
    })
    .strict()
    .refine((value) => Boolean(value.memberEmail) !== Boolean(value.teamId), "exactly one of memberEmail or teamId is required"),
};

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsolePeopleController {
  constructor(
    private readonly access: ConsoleAccessService,
    private readonly people: OrganizationPeopleService,
    // Optional so the controller can be built without email wiring; the module always provides it.
    @Optional() private readonly invites?: MemberInviteService,
  ) {}

  /** Which organizations an email belongs to. Only the console's server asks, at sign-in. */
  @Get("memberships")
  async memberships(@Query("email") rawEmail: string, @Req() req: ConsoleRequest) {
    if (actorOf(req).kind !== "platform") throw new ForbiddenError("Membership lookup is for the console's server");
    return { success: true, data: await this.people.membershipsOf(parse(emailSchema, rawEmail, "email")) };
  }

  @Get("organizations/:organizationId/me")
  async me(@Param("organizationId") organizationId: string, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "organization.read");
    return {
      success: true,
      data: {
        actor: actor.kind === "member" ? { kind: "member", email: actor.email } : { kind: "platform" },
        platformAccess: hasPlatformAccess(actor),
        organizationRole: hasPlatformAccess(actor) ? "owner" : access.organizationRole,
        projectRoles: Object.fromEntries(access.projectRoles),
      },
    };
  }

  @Get("organizations/:organizationId/members")
  async listMembers(@Param("organizationId") organizationId: string, @Query() query: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const page = parsePageQuery(query, 1);
    await this.access.require(actorOf(req), org, "organization.read");
    const { items, nextCursor } = await this.people.listMembers(org, page);
    return { success: true, data: items, meta: { nextCursor } };
  }

  @Put("organizations/:organizationId/members/:email")
  async setMember(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const memberEmail = parse(emailSchema, params.email, "email");
    const input = parse(schemas.setMember, body, "body");
    const actor = actorOf(req);
    // Whether the change touches an owner is decided inside the people lock, from the role as it
    // is when the change is made, not from an earlier read.
    const access = await this.access.require(actor, org, "organization.members.manage");
    const projects = input.projects ?? [];
    if (new Set(projects.map((entry) => entry.projectId)).size !== projects.length) {
      throw new ValidationError("Each project can be listed once");
    }
    // Every project role needs the right to manage that project, checked before anything changes.
    for (const entry of projects) await this.access.require(actor, org, "project.manage", { projectId: entry.projectId });
    const label = actorLabel(actor, input.actor);
    // The membership and its project roles are saved together: if one role is refused, none of it is
    // saved, so a retry still finds a new member and still sends the invite.
    const member = await this.people.setMemberWithProjectRoles(org, memberEmail, input.role, projects, label, {
      mayManageOwners: canPerform(actor, access, "organization.owners.manage"),
    });
    // A new member is emailed an invite. Sending never fails the change, which is already saved.
    const { invite: shouldInvite, ...saved } = member;
    const invite =
      !shouldInvite || !this.invites
        ? null
        : await this.invites.invite({ organizationId: org, email: memberEmail, role: input.role, invitedBy: label, ...inviterName(actor) });
    return { success: true, data: { ...saved, invite } };
  }

  /** Renews an unaccepted invite for another 7 days and emails it again. */
  @Post("organizations/:organizationId/members/:email/invite")
  async resendInvite(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const memberEmail = parse(emailSchema, params.email, "email");
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "organization.members.manage");
    const label = actorLabel(actor);
    const renewed = await this.people.resendInvite(org, memberEmail, label, { mayManageOwners: canPerform(actor, access, "organization.owners.manage") });
    const invite = this.invites
      ? await this.invites.invite({ organizationId: org, email: memberEmail, role: renewed.role, invitedBy: label, ...inviterName(actor) })
      : null;
    return { success: true, data: { ...renewed, invite } };
  }

  @Put("organizations/:organizationId/members/:email/status")
  async setMemberStatus(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const memberEmail = parse(emailSchema, params.email, "email");
    const input = parse(schemas.memberStatus, body, "body");
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "organization.members.manage");
    return {
      success: true,
      data: await this.people.setMemberStatus(org, memberEmail, input.status, actorLabel(actor, input.actor), {
        mayManageOwners: canPerform(actor, access, "organization.owners.manage"),
      }),
    };
  }

  @Delete("organizations/:organizationId/members/:email")
  async removeMember(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const memberEmail = parse(emailSchema, params.email, "email");
    const actor = actorOf(req);
    const access = await this.access.require(actor, org, "organization.members.manage");
    return {
      success: true,
      data: await this.people.removeMember(org, memberEmail, actorLabel(actor), {
        mayManageOwners: canPerform(actor, access, "organization.owners.manage"),
      }),
    };
  }

  @Get("organizations/:organizationId/teams")
  async listTeams(@Param("organizationId") organizationId: string, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    await this.access.require(actorOf(req), org, "organization.read");
    return { success: true, data: await this.people.listTeams(org) };
  }

  @Post("organizations/:organizationId/teams")
  async createTeam(@Param("organizationId") organizationId: string, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, organizationId, "organizationId");
    const input = parse(schemas.createTeam, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.teams.manage");
    return { success: true, data: await this.people.createTeam(org, input, actorLabel(actor, input.actor)) };
  }

  @Put("organizations/:organizationId/teams/:teamId/members/:email")
  async addTeamMember(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.teams.manage");
    const data = await this.people.addTeamMember(org, parse(resourceIdSchema("tm"), params.teamId, "teamId"), parse(emailSchema, params.email, "email"), actorLabel(actor));
    return { success: true, data };
  }

  @Delete("organizations/:organizationId/teams/:teamId/members/:email")
  async removeTeamMember(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.teams.manage");
    const data = await this.people.removeTeamMember(org, parse(resourceIdSchema("tm"), params.teamId, "teamId"), parse(emailSchema, params.email, "email"), actorLabel(actor));
    return { success: true, data };
  }

  /** Deletes a team with its memberships and project roles. 409 LAST_PROJECT_ADMIN if a project would lose its last administrator. */
  @Delete("organizations/:organizationId/teams/:teamId")
  async deleteTeam(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const org = parse(organizationIdSchema, params.organizationId, "organizationId");
    const actor = actorOf(req);
    await this.access.require(actor, org, "organization.teams.manage");
    return { success: true, data: await this.people.deleteTeam(org, parse(resourceIdSchema("tm"), params.teamId, "teamId"), actorLabel(actor)) };
  }

  @Get("organizations/:organizationId/projects/:projectId/roles")
  async listProjectRoles(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    await this.access.require(actorOf(req), organizationId, "project.read", { projectId });
    return { success: true, data: await this.people.listProjectRoles(organizationId, projectId) };
  }

  @Put("organizations/:organizationId/projects/:projectId/roles")
  async setProjectRole(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const input = parse(schemas.setProjectRole, body, "body");
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    const assignee = input.memberEmail ? { memberEmail: input.memberEmail } : { teamId: input.teamId as string };
    return {
      success: true,
      data: await this.people.setProjectRole(organizationId, projectId, assignee, input.role, actorLabel(actor, input.actor)),
    };
  }

  @Delete("organizations/:organizationId/projects/:projectId/roles/:assignmentId")
  async removeProjectRole(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { organizationId, projectId } = projectScope(params);
    const actor = actorOf(req);
    await this.access.require(actor, organizationId, "project.manage", { projectId });
    const assignmentId = parse(resourceIdSchema("pra"), params.assignmentId, "assignmentId");
    return { success: true, data: await this.people.removeProjectRole(organizationId, projectId, assignmentId, actorLabel(actor)) };
  }
}

/** The inviting person's Google name, for the invite email. */
function inviterName(actor: ConsoleActor): { invitedByName?: string } {
  return actor.kind === "member" && actor.name ? { invitedByName: actor.name } : {};
}
