import { AppError, ForbiddenError } from "@shared/errors";
import type { EnvironmentKind } from "./control-plane.types";

export type OrganizationRole = "owner" | "admin" | "developer" | "viewer";
export type ProjectRole = "operator" | "admin" | "developer" | "viewer";

export type ConsoleActor =
  | { kind: "platform"; id: string }
  | {
      kind: "member";
      email: string;
      subject: string;
      platformAdmin: boolean;
      name?: string;
    };

export interface MemberAccess {
  organizationRole: OrganizationRole | undefined;
  operatorProjects?: string[];
  projectRoles: Map<string, ProjectRole>;
}

export type ConsoleAction =
  | "organization.read"
  | "organization.members.manage"
  | "organization.owners.manage"
  | "organization.teams.manage"
  | "organization.quotas.manage"
  | "organization.audit.read"
  | "project.create"
  | "project.read"
  | "project.finance"
  | "project.manage"
  | "environment.read"
  | "environment.write";

const PROJECT_RANK: Record<ProjectRole, number> = { viewer: 1, operator: 2, developer: 3, admin: 4 };

export function normalizeOrganizationRole(stored: string): OrganizationRole | undefined {
  switch (stored) {
    case "owner":
    case "admin":
    case "developer":
    case "viewer":
      return stored;
    default:
      return undefined;
  }
}

export function strongerProjectRole(left: ProjectRole | undefined, right: ProjectRole): ProjectRole {
  return !left || PROJECT_RANK[right] > PROJECT_RANK[left] ? right : left;
}

export function hasPlatformAccess(actor: ConsoleActor): boolean {
  return actor.kind === "platform" || actor.platformAdmin;
}

export function requireOperatorPerson(actor: ConsoleActor): string {
  if (actor.kind === "platform") throw new AppError("Sign in as an APICenter operator to perform this action", 403, "PERSON_REQUIRED");
  if (!actor.platformAdmin) throw new ForbiddenError("Only APICenter platform operators can perform this action");
  return actor.email;
}

export function effectiveProjectRole(access: MemberAccess, projectId: string): ProjectRole | undefined {
  if (access.organizationRole === "owner" || access.organizationRole === "admin") return "admin";
  if (!access.organizationRole) return undefined;
  return access.projectRoles.get(projectId);
}

export function canPerform(
  actor: ConsoleActor,
  access: MemberAccess,
  action: ConsoleAction,
  target: { projectId?: string; environmentKind?: EnvironmentKind } = {},
): boolean {
  if (hasPlatformAccess(actor)) return true;
  const role = access.organizationRole;
  if (!role) return false;

  switch (action) {
    case "organization.read":
      return true;
    case "organization.owners.manage":
      return role === "owner";
    case "organization.members.manage":
    case "organization.teams.manage":
    case "organization.quotas.manage":
    case "organization.audit.read":
      return role === "owner" || role === "admin";
    case "project.create":
      return role !== "viewer";
    default:
      break;
  }

  if (!target.projectId) return false;
  const projectRole = effectiveProjectRole(access, target.projectId);
  if (!projectRole) return false;

  switch (action) {
    case "project.read":
    case "environment.read":
      return true;
    case "project.finance":
      return projectRole === "admin" || projectRole === "operator" || !!access.operatorProjects?.includes(target.projectId);
    case "project.manage":
      return projectRole === "admin";
    case "environment.write":
      return target.environmentKind === "test" ? PROJECT_RANK[projectRole] >= PROJECT_RANK.developer : projectRole === "admin";
    default:
      return false;
  }
}

export type AuditScope = { kind: "organization" } | { kind: "projects"; projectIds: string[] };

export function auditScope(actor: ConsoleActor, access: MemberAccess): AuditScope | undefined {
  if (canPerform(actor, access, "organization.audit.read")) return { kind: "organization" };
  if (!access.organizationRole) return undefined;
  const projectIds = [...access.projectRoles].filter(([, role]) => role === "admin").map(([projectId]) => projectId);
  return projectIds.length ? { kind: "projects", projectIds } : undefined;
}
