// Organization members, teams and project role assignments.

import { Injectable, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { PrismaService } from "@database/prisma.service";
import { AuditEventsService } from "@audit/audit-events.service";
import { ConfigService } from "@config/config.service";
import { AppError, ForbiddenError, NotFoundError } from "@shared/errors";
import { normalizeOrganizationRole, type OrganizationRole, type ProjectRole } from "./console-access.policy";
import { consoleAccessCacheFor } from "./console-access-cache";
import { withTenant, type TenantDb } from "./tenant-transaction";
import { recordControlPlaneAudit, uniqueOrConflict } from "./control-plane-audit";
import { capList, pageFrom, UNPAGED_LIST_CAP, type PageQuery } from "./list-page";
import { assertProjectsKeepAdministrator } from "./project-admin-guard";
import { PlatformOperatorsService } from "./platform-operators.service";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function prefixedId(prefix: "tm" | "pra"): string {
  let out = "";
  while (out.length < 24) {
    for (const byte of randomBytes(48)) {
      if (byte < 252) out += ALPHABET[byte % 36];
      if (out.length === 24) break;
    }
  }
  return `${prefix}_${out}`;
}

@Injectable()
export class OrganizationPeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditEventsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly operators?: PlatformOperatorsService,
  ) {}

  // ── Members ──────────────────────────────────────────────────────────────

  /**
   * The organizations an email belongs to, across all organizations, for console sign-in. Platform
   * operators (PLATFORM_ADMIN_EMAILS) act in every organization.
   */
  async membershipsOf(email: string) {
    const rows = await this.prisma.organizationMember.findMany({
      where: { email },
      include: { organization: { select: { slug: true, name: true } } },
      orderBy: { organizationId: "asc" },
    });
    const platformAdmin = this.operators ? await this.operators.isOperator(email) : this.config?.platformAdminEmails.includes(email) ?? false;
    return {
      email,
      platformAdmin,
      // Suspended members and expired invites cannot sign in; a pending invite can, and accepts.
      memberships: rows.filter((row) => memberCanSignIn(row)).map((row) => ({
        organizationId: row.organizationId,
        organizationSlug: row.organization.slug,
        organizationName: row.organization.name,
        role: normalizeOrganizationRole(row.role) ?? "viewer",
      })),
      // Platform operators act in every organization, so the console offers all of them.
      ...(platformAdmin ? { organizations: await this.activeOrganizations() } : {}),
    };
  }

  private async activeOrganizations() {
    const organizations = await this.prisma.organization.findMany({
      where: { status: "active" },
      select: { id: true, slug: true, name: true },
      orderBy: { name: "asc" },
    });
    return organizations.map((organization) => ({
      organizationId: organization.id,
      organizationSlug: organization.slug,
      organizationName: organization.name,
    }));
  }

  /** A page of members, by email. */
  async listMembers(organizationId: string, page: PageQuery) {
    return this.tenant(organizationId, async (db) => {
      const rows = await db.organizationMember.findMany({
        where: { organizationId, ...(page.after ? { email: { gt: page.after[0] } } : {}) },
        orderBy: { email: "asc" },
        take: page.limit + 1,
      });
      const { items: members, nextCursor } = pageFrom(rows, page.limit, (member) => [member.email]);
      // Each member's own project roles (not those through teams), with the project's name.
      const emails = members.map((member) => member.email);
      const assignments = emails.length
        ? await db.cpProjectRoleAssignment.findMany({ where: { organizationId, memberEmail: { in: emails } }, select: { memberEmail: true, projectId: true, role: true } })
        : [];
      const projectIds = [...new Set(assignments.map((row) => row.projectId))];
      const projects = projectIds.length
        ? await db.cpProject.findMany({ where: { organizationId, id: { in: projectIds } }, select: { id: true, name: true } })
        : [];
      const projectName = new Map(projects.map((project) => [project.id, project.name]));
      const items = members.map((member) => ({
        email: member.email,
        role: normalizeOrganizationRole(member.role) ?? "viewer",
        status: member.status === "invited" && !inviteIsPending(member) ? "invite_expired" : member.status,
        inviteExpiresAt: member.inviteExpiresAt?.toISOString() ?? null,
        identityLinked: Boolean(member.subject),
        addedAt: member.createdAt?.toISOString() ?? null,
        addedBy: member.createdBy ?? null,
        projects: assignments
          .filter((row) => row.memberEmail === member.email && projectName.has(row.projectId))
          .map((row) => ({ projectId: row.projectId, name: projectName.get(row.projectId) as string, role: row.role }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      }));
      return { items, nextCursor };
    });
  }

  /**
   * Adds a member, or changes a member's role. A new member is invited: they can sign in until the
   * invite expires, and their first verified sign-in accepts it. `invite` is true for a new member,
   * whose invite email should go out; resendInvite renews an unaccepted one. `mayManageOwners`: whether
   * the actor may make, change or remove an owner (internal callers default to yes).
   */
  async setMember(organizationId: string, email: string, role: OrganizationRole, actor: string, options: { mayManageOwners: boolean } = { mayManageOwners: true }) {
    return this.setMemberWithProjectRoles(organizationId, email, role, [], actor, options);
  }

  /**
   * Adds or changes a member and gives their project roles in one transaction: either all of it is
   * saved, or none of it. So a failed role never leaves a new member saved without the invite email,
   * and a retry still sees a new member (`invite: true`) and sends it.
   */
  async setMemberWithProjectRoles(
    organizationId: string,
    email: string,
    role: OrganizationRole,
    projects: { projectId: string; role: ProjectRole }[],
    actor: string,
    options: { mayManageOwners: boolean } = { mayManageOwners: true },
  ) {
    const { previous, invite } = await this.mutate(organizationId, async (db) => {
      await requireOrganization(db, organizationId);
      const existing = await db.organizationMember.findUnique({ where: { organization_members_pkey: { organizationId, email } } });
      const current = existing ? normalizeOrganizationRole(existing.role) : undefined;
      if ((role === "owner" || current === "owner") && !options.mayManageOwners) throw new ForbiddenError(OWNERS_ONLY);
      if (current === "owner" && role !== "owner" && existing?.status === "active") await assertNotLastOwner(db, organizationId);
      await db.organizationMember.upsert({
        where: { organization_members_pkey: { organizationId, email } },
        create: { organizationId, email, role, createdBy: actor, status: "invited", inviteExpiresAt: new Date(Date.now() + INVITE_VALIDITY_MS) },
        update: { role },
      });
      await this.recordAudit(db, { organizationId }, "control_plane.member.set", actor, `${organizationId}:${email}`, {
        role,
        previousRole: current ?? null,
        invited: !existing,
      });
      for (const entry of projects) await this.applyProjectRole(db, organizationId, entry.projectId, { memberEmail: email }, entry.role, actor);
      return { previous: current, invite: !existing };
    });
    return { email, role, previousRole: previous ?? null, invite };
  }

  /** Gives an unaccepted invite a fresh expiry. Returns the role, for the invite email. */
  async resendInvite(organizationId: string, email: string, actor: string, options: { mayManageOwners: boolean } = { mayManageOwners: true }) {
    const role = await this.mutate(organizationId, async (db) => {
      const existing = await db.organizationMember.findUnique({ where: { organization_members_pkey: { organizationId, email } } });
      if (!existing) throw new NotFoundError(`'${email}' is not a member`);
      if (existing.status !== "invited") throw new AppError("This member has already accepted their invite", 409, "INVITE_ALREADY_ACCEPTED");
      const memberRole = normalizeOrganizationRole(existing.role) ?? "viewer";
      if (memberRole === "owner" && !options.mayManageOwners) throw new ForbiddenError(OWNERS_ONLY);
      await db.organizationMember.update({
        where: { organization_members_pkey: { organizationId, email } },
        data: { inviteExpiresAt: new Date(Date.now() + INVITE_VALIDITY_MS) },
      });
      await this.recordAudit(db, { organizationId }, "control_plane.member.invite_renewed", actor, `${organizationId}:${email}`, { role: memberRole });
      return memberRole;
    });
    return { email, role };
  }

  /** Suspends or restores a member who has accepted their invite. A suspended member cannot sign in or act. */
  async setMemberStatus(
    organizationId: string,
    email: string,
    status: "active" | "suspended",
    actor: string,
    options: { mayManageOwners: boolean } = { mayManageOwners: true },
  ) {
    await this.mutate(organizationId, async (db) => {
      const existing = await db.organizationMember.findUnique({ where: { organization_members_pkey: { organizationId, email } } });
      if (!existing) throw new NotFoundError(`'${email}' is not a member`);
      if (existing.status === "invited") {
        throw new AppError("This member has not accepted their invite; remove them instead of suspending", 409, "MEMBER_NOT_ACCEPTED");
      }
      const role = normalizeOrganizationRole(existing.role);
      if (role === "owner" && !options.mayManageOwners) throw new ForbiddenError(OWNERS_ONLY);
      if (status === "suspended" && existing.status === "active") {
        if (role === "owner") await assertNotLastOwner(db, organizationId);
        await assertProjectsKeepAdministrator(db, organizationId, { kind: "member", email });
      }
      await db.organizationMember.update({ where: { organization_members_pkey: { organizationId, email } }, data: { status } });
      await this.recordAudit(db, { organizationId }, `control_plane.member.${status === "suspended" ? "suspended" : "restored"}`, actor, `${organizationId}:${email}`, {
        previousStatus: existing.status,
      });
    });
    return { email, status };
  }

  async removeMember(organizationId: string, email: string, actor: string, options: { mayManageOwners: boolean } = { mayManageOwners: true }) {
    await this.mutate(organizationId, async (db) => {
      const current = await roleOf(db, organizationId, email);
      if (!current) throw new NotFoundError(`'${email}' is not a member`);
      if (current === "owner" && !options.mayManageOwners) throw new ForbiddenError(OWNERS_ONLY);
      if (current === "owner") await assertNotLastOwner(db, organizationId);
      await assertProjectsKeepAdministrator(db, organizationId, { kind: "member", email });
      await db.organizationMember.delete({ where: { organization_members_pkey: { organizationId, email } } });
      await this.recordAudit(db, { organizationId }, "control_plane.member.removed", actor, `${organizationId}:${email}`, { previousRole: current });
    });
    return { email, removed: true };
  }

  // ── Teams ────────────────────────────────────────────────────────────────

  async createTeam(organizationId: string, input: { slug: string; name: string }, actor: string) {
    const team = await uniqueOrConflict(`Team slug '${input.slug}' is already used`, () =>
      this.tenant(organizationId, async (db) => {
        await requireOrganization(db, organizationId);
        const created = await db.cpTeam.create({ data: { id: prefixedId("tm"), organizationId, slug: input.slug, name: input.name, createdBy: actor } });
        await this.recordAudit(db, { organizationId }, "control_plane.team.created", actor, created.id, { organizationId, slug: created.slug });
        return created;
      }),
    );
    return { ...team, members: [] as string[] };
  }

  /** Deletes a team with its memberships and project roles, unless a project would lose its last administrator. */
  async deleteTeam(organizationId: string, teamId: string, actor: string) {
    await this.mutate(organizationId, async (db) => {
      const found = await db.cpTeam.findFirst({ where: { id: teamId, organizationId } });
      if (!found) throw new NotFoundError(`Team '${teamId}' was not found`);
      await assertProjectsKeepAdministrator(db, organizationId, { kind: "team", teamId });
      await db.cpProjectRoleAssignment.deleteMany({ where: { organizationId, teamId } });
      await db.cpTeamMember.deleteMany({ where: { organizationId, teamId } });
      await db.cpTeam.delete({ where: { id: teamId } });
      await this.recordAudit(db, { organizationId }, "control_plane.team.deleted", actor, teamId, { slug: found.slug });
    });
    return { id: teamId, deleted: true };
  }

  async listTeams(organizationId: string) {
    return this.tenant(organizationId, async (db) => {
      const teams = capList(
        await db.cpTeam.findMany({ where: { organizationId }, orderBy: [{ slug: "asc" }, { id: "asc" }], take: UNPAGED_LIST_CAP + 1 }),
        `Teams of organization ${organizationId}`,
      );
      const members = await db.cpTeamMember.findMany({ where: { organizationId, teamId: { in: teams.map((team) => team.id) } } });
      return teams.map((team) => ({
        ...team,
        members: members.filter((member) => member.teamId === team.id).map((member) => member.email).sort(),
      }));
    });
  }

  async addTeamMember(organizationId: string, teamId: string, email: string, actor: string) {
    await this.mutate(organizationId, async (db) => {
      await requireTeam(db, organizationId, teamId);
      if (!(await roleOf(db, organizationId, email))) {
        throw new AppError(`'${email}' must be an organization member before joining a team`, 409, "NOT_A_MEMBER");
      }
      await db.cpTeamMember.upsert({
        where: { teamId_email: { teamId, email } },
        create: { organizationId, teamId, email, createdBy: actor },
        update: {},
      });
      await this.recordAudit(db, { organizationId }, "control_plane.team.member_added", actor, teamId, { email });
    });
    return { teamId, email };
  }

  async removeTeamMember(organizationId: string, teamId: string, email: string, actor: string) {
    await this.mutate(organizationId, async (db) => {
      await requireTeam(db, organizationId, teamId);
      await assertProjectsKeepAdministrator(db, organizationId, { kind: "teamMember", teamId, email });
      await db.cpTeamMember.deleteMany({ where: { organizationId, teamId, email } });
      await this.recordAudit(db, { organizationId }, "control_plane.team.member_removed", actor, teamId, { email });
    });
    return { teamId, email, removed: true };
  }

  // ── Project roles ────────────────────────────────────────────────────────

  async listProjectRoles(organizationId: string, projectId: string) {
    return this.tenant(organizationId, async (db) => {
      await requireProject(db, organizationId, projectId);
      return db.cpProjectRoleAssignment.findMany({ where: { organizationId, projectId }, orderBy: { createdAt: "asc" } });
    });
  }

  async setProjectRole(
    organizationId: string,
    projectId: string,
    assignee: { memberEmail: string } | { teamId: string },
    role: ProjectRole,
    actor: string,
  ) {
    return this.mutate(organizationId, (db) => this.applyProjectRole(db, organizationId, projectId, assignee, role, actor));
  }

  private async applyProjectRole(
    db: TenantDb,
    organizationId: string,
    projectId: string,
    assignee: { memberEmail: string } | { teamId: string },
    role: ProjectRole,
    actor: string,
  ) {
    await requireProject(db, organizationId, projectId);
    if ("memberEmail" in assignee) {
      if (!(await roleOf(db, organizationId, assignee.memberEmail))) {
        throw new AppError(`'${assignee.memberEmail}' must be an organization member first`, 409, "NOT_A_MEMBER");
      }
    } else {
      await requireTeam(db, organizationId, assignee.teamId);
    }
    const where = { organizationId, projectId, ...assignee };
    const existing = await db.cpProjectRoleAssignment.findFirst({ where });
    if (existing?.role === "admin" && role !== "admin") {
      await assertProjectsKeepAdministrator(db, organizationId, { kind: "assignment", assignmentId: existing.id });
    }
    const assignment = existing
      ? await db.cpProjectRoleAssignment.update({ where: { id: existing.id }, data: { role } })
      : await db.cpProjectRoleAssignment.create({ data: { id: prefixedId("pra"), ...where, role, createdBy: actor } });
    await this.recordAudit(db, { organizationId, projectId }, "control_plane.project_role.set", actor, assignment.id, { projectId, ...assignee, role });
    return assignment;
  }

  async removeProjectRole(organizationId: string, projectId: string, assignmentId: string, actor: string) {
    await this.mutate(organizationId, async (db) => {
      const existing = await db.cpProjectRoleAssignment.findFirst({ where: { id: assignmentId, organizationId, projectId } });
      if (!existing) throw new NotFoundError(`Role assignment '${assignmentId}' was not found`);
      if (existing.role === "admin") await assertProjectsKeepAdministrator(db, organizationId, { kind: "assignment", assignmentId });
      await db.cpProjectRoleAssignment.delete({ where: { id: assignmentId } });
      await this.recordAudit(db, { organizationId, projectId }, "control_plane.project_role.removed", actor, assignmentId, { projectId });
    });
    return { id: assignmentId, removed: true };
  }

  /** Makes the creator of a project its administrator. */
  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * A change to members, teams or project roles. Changes in one organization run one at a time:
   * "is this the last owner?" and "does every project keep an administrator?" read other rows, and
   * two concurrent demotions could otherwise both pass and leave none.
   */
  private mutate<T>(organizationId: string, work: (db: TenantDb) => Promise<T>): Promise<T> {
    return this.tenant(organizationId, async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cp_people:${organizationId}`}, 0))`;
      return work(db);
    });
  }

  /** Every people change can change someone's console access, so cached access is dropped after each. */
  private async tenant<T>(organizationId: string, work: (db: TenantDb) => Promise<T>): Promise<T> {
    try {
      return await withTenant(this.prisma, { organizationId }, work);
    } finally {
      consoleAccessCacheFor(this.prisma).invalidateOrganization(organizationId);
    }
  }

  /** Records a people change in its own transaction; the resource type is the event's second segment. */
  private recordAudit(db: TenantDb, owner: { organizationId: string; projectId?: string }, type: string, actor: string, resourceId: string, payload: Record<string, unknown>) {
    return recordControlPlaneAudit(this.audit, db, {
      type,
      actor,
      actionFamily: "registration",
      organizationId: owner.organizationId,
      projectId: owner.projectId,
      resourceType: type.split(".")[1],
      resourceId,
      payload,
    });
  }

}

const OWNERS_ONLY = "Your role does not allow organization owners.manage";

/** How long an invite can be accepted. Adding the member again renews it. */
export const INVITE_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;

export function inviteIsPending(member: { status: string; inviteExpiresAt: Date | null }, now = Date.now()): boolean {
  return member.status === "invited" && member.inviteExpiresAt !== null && member.inviteExpiresAt.getTime() > now;
}

export function memberCanSignIn(member: { status: string; inviteExpiresAt: Date | null }, now = Date.now()): boolean {
  return member.status === "active" || inviteIsPending(member, now);
}

async function roleOf(db: TenantDb, organizationId: string, email: string): Promise<OrganizationRole | undefined> {
  const member = await db.organizationMember.findUnique({ where: { organization_members_pkey: { organizationId, email } } });
  return member ? normalizeOrganizationRole(member.role) : undefined;
}

async function assertNotLastOwner(db: TenantDb, organizationId: string) {
  const owners = await db.organizationMember.count({ where: { organizationId, role: "owner", status: "active" } });
  if (owners <= 1) throw new AppError("An organization must keep at least one owner", 409, "LAST_OWNER");
}

async function requireOrganization(db: TenantDb, organizationId: string) {
  if (!(await db.organization.findUnique({ where: { id: organizationId } }))) {
    throw new NotFoundError(`Organization '${organizationId}' was not found`);
  }
}

async function requireTeam(db: TenantDb, organizationId: string, teamId: string) {
  if (!(await db.cpTeam.findFirst({ where: { id: teamId, organizationId } }))) {
    throw new NotFoundError(`Team '${teamId}' was not found`);
  }
}

async function requireProject(db: TenantDb, organizationId: string, projectId: string) {
  if (!(await db.cpProject.findFirst({ where: { id: projectId, organizationId } }))) {
    throw new NotFoundError(`Project '${projectId}' was not found`);
  }
}
