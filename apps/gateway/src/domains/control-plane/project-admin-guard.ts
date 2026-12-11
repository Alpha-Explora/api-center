import { AppError } from "@shared/errors";
import type { TenantDb } from "./tenant-transaction";

export interface ProjectAdministrators {
  organizationAdmins: number;
  adminAssignments: Array<{ memberEmail: string | null; teamId: string | null }>;
  activeMembers: ReadonlySet<string>;
  teamMembers: ReadonlyMap<string, readonly string[]>;
}

export function hasProjectAdministrator(state: ProjectAdministrators): boolean {
  if (state.organizationAdmins > 0) return true;
  return state.adminAssignments.some((assignment) =>
    assignment.memberEmail
      ? state.activeMembers.has(assignment.memberEmail)
      : (state.teamMembers.get(assignment.teamId ?? "") ?? []).some((email) => state.activeMembers.has(email)),
  );
}

export type AdministratorChange =
  | { kind: "assignment"; assignmentId: string }
  | { kind: "member"; email: string }
  | { kind: "teamMember"; teamId: string; email: string }
  | { kind: "team"; teamId: string };

type Member = { email: string; role: string };
type Assignment = { id: string; projectId: string; memberEmail: string | null; teamId: string | null };
type TeamMember = { teamId: string; email: string };

const administersOrganization = (member: Member) => member.role === "owner" || member.role === "admin";

export async function assertProjectsKeepAdministrator(db: TenantDb, organizationId: string, change: AdministratorChange): Promise<void> {
  const members: Member[] = await db.organizationMember.findMany({ where: { organizationId, status: "active" }, select: { email: true, role: true } });
  const membersAfter = change.kind === "member" ? members.filter((member) => member.email !== change.email) : members;
  if (membersAfter.some(administersOrganization)) return;

  const assignments: Assignment[] = await db.cpProjectRoleAssignment.findMany({
    where: { organizationId, role: "admin" },
    select: { id: true, projectId: true, memberEmail: true, teamId: true },
  });
  const teamMembers: TeamMember[] = await db.cpTeamMember.findMany({ where: { organizationId }, select: { teamId: true, email: true } });
  const before = administratorsOf(members, assignments, teamMembers);
  const after = administratorsOf(
    membersAfter,
    change.kind === "assignment"
      ? assignments.filter((assignment) => assignment.id !== change.assignmentId)
      : change.kind === "team"
        ? assignments.filter((assignment) => assignment.teamId !== change.teamId)
        : assignments,
    change.kind === "teamMember"
      ? teamMembers.filter((row) => !(row.teamId === change.teamId && row.email === change.email))
      : change.kind === "team"
        ? teamMembers.filter((row) => row.teamId !== change.teamId)
        : teamMembers,
  );

  const projectIds = members.some(administersOrganization)
    ? (await db.cpProject.findMany({ where: { organizationId }, select: { id: true } })).map((project) => project.id)
    : [...new Set(assignments.map((assignment) => assignment.projectId))];
  for (const projectId of projectIds) {
    if (hasProjectAdministrator(before(projectId)) && !hasProjectAdministrator(after(projectId))) {
      throw new AppError(
        "This is the project's last administrator, and the organization has no owner or admin to take over. Make someone else a project admin first.",
        409,
        "LAST_PROJECT_ADMIN",
      );
    }
  }
}

function administratorsOf(members: Member[], assignments: Assignment[], rows: TeamMember[]): (projectId: string) => ProjectAdministrators {
  const organizationAdmins = members.filter(administersOrganization).length;
  const activeMembers = new Set(members.map((member) => member.email));
  const teamMembers = new Map<string, string[]>();
  for (const row of rows) teamMembers.set(row.teamId, [...(teamMembers.get(row.teamId) ?? []), row.email]);
  return (projectId) => ({
    organizationAdmins,
    adminAssignments: assignments.filter((assignment) => assignment.projectId === projectId),
    activeMembers,
    teamMembers,
  });
}
