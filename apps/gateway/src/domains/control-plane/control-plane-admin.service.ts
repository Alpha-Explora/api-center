import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { PrismaService } from "@database/prisma.service";
import { AuditEventsService } from "@audit/audit-events.service";
import { AppError, NotFoundError, ValidationError } from "@shared/errors";
import { isCatalogedAction, isKnownCapability, listCapabilities } from "./capability-catalog";
import { generateApplicationCredential, newResourceId } from "./application-credential";
import type { EnvironmentKind } from "./control-plane.types";
import { withTenant, type TenantDb } from "./tenant-transaction";
import { recordControlPlaneAudit, uniqueOrConflict } from "./control-plane-audit";
import { afterCreatedAt, pageFrom, type PageQuery } from "./list-page";
import { consoleAccessCacheFor } from "./console-access-cache";
import { assertMerchantBinding } from "./merchant-binding";

const DEFAULT_CREDENTIAL_LIFETIME_DAYS = 90;

export interface EnvironmentScope {
  organizationId: string;
  projectId: string;
  environmentKind: EnvironmentKind;
}

type ScopedEnvironment = { id: string; organizationId: string; projectId: string; kind: EnvironmentKind; status: string };

@Injectable()
export class ControlPlaneAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditEventsService,
  ) {}

  listCapabilities() {
    return listCapabilities();
  }

  async createProject(organizationId: string, input: { slug: string; name: string }, actor: string, options: { creatorAdmin?: string } = {}) {
    const projectId = newResourceId("prj");
    const environmentId = newResourceId("env");
    const project = await uniqueOrConflict(`Project slug '${input.slug}' is already used`, () =>
      this.tenant(organizationId, async (db) => {
        const organization = await db.organization.findUnique({ where: { id: organizationId } });
        if (!organization) throw new NotFoundError(`Organization '${organizationId}' was not found`);
        if (organization.status !== "active") {
          throw new AppError("Organization is not active", 409, "ORGANIZATION_INACTIVE");
        }
        const created = await db.cpProject.create({
          data: { id: projectId, organizationId, slug: input.slug, name: input.name, createdBy: actor },
        });
        await db.cpEnvironment.create({
          data: { id: environmentId, organizationId, projectId, kind: "test" },
        });
        if (options.creatorAdmin) {
          await db.cpProjectRoleAssignment.create({
            data: { id: newResourceId("pra"), organizationId, projectId, memberEmail: options.creatorAdmin, role: "admin", createdBy: options.creatorAdmin },
          });
        }
        await this.recordAudit(db, { organizationId, projectId }, "control_plane.project.created", actor, "cp_project", projectId, "test", {
          organizationId,
          slug: created.slug,
        });
        return created;
      }),
    );
    if (options.creatorAdmin) consoleAccessCacheFor(this.prisma).invalidateOrganization(organizationId);
    return this.getProject(organizationId, project.id);
  }

  async setProjectStatus(organizationId: string, projectId: string, status: "active" | "archived", actor: string) {
    const project = await this.tenant(organizationId, async (db) => {
      const found = await db.cpProject.findFirst({ where: { id: projectId, organizationId } });
      if (!found) throw new NotFoundError(`Project '${projectId}' was not found`);
      if (found.status === "suspended") {
        throw new AppError("An APICenter operator suspended this project; ask them to restore it", 403, "SUSPENDED_BY_PLATFORM");
      }
      const updated = await db.cpProject.update({ where: { id: projectId }, data: { status } });
      await this.recordAudit(db, { organizationId, projectId }, `control_plane.project.${status === "archived" ? "archived" : "restored"}`, actor, "cp_project", projectId, "test", {});
      return updated;
    });
    return project;
  }

  async renameProject(organizationId: string, projectId: string, name: string, actor: string) {
    return this.tenant(organizationId, async (db) => {
      const found = await db.cpProject.findFirst({ where: { id: projectId, organizationId } });
      if (!found) throw new NotFoundError(`Project '${projectId}' was not found`);
      if (found.name === name) return found;
      const renamed = await db.cpProject.update({ where: { id: projectId }, data: { name } });
      await this.recordAudit(db, { organizationId, projectId }, "control_plane.project.renamed", actor, "cp_project", projectId, "test", { name, previousName: found.name });
      return renamed;
    });
  }

  async setApplicationStatus(scope: EnvironmentScope, applicationId: string, status: "active" | "suspended", actor: string) {
    return this.tenant(scope.organizationId, async (db) => {
      const found = await this.resolveApplication(db, scope, applicationId);
      const application = await db.cpApplication.update({ where: { id: found.id }, data: { status } });
      await this.recordAudit(
        db,
        scope,
        `control_plane.application.${status === "suspended" ? "suspended" : "resumed"}`,
        actor,
        "cp_application",
        applicationId,
        scope.environmentKind,
        {},
      );
      return application;
    });
  }

  async listProjects(organizationId: string, page: PageQuery, onlyIds?: string[], now = new Date()) {
    return this.tenant(organizationId, async (db) => {
      const rows = await db.cpProject.findMany({
        where: { organizationId, ...(onlyIds ? { id: { in: onlyIds } } : {}), ...afterCreatedAt(page.after) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: page.limit + 1,
      });
      const { items, nextCursor } = pageFrom(rows, page.limit, (project) => [project.createdAt.toISOString(), project.id]);
      const ids = items.map((project) => project.id);
      if (ids.length === 0) return { items: [], nextCursor };
      const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const [environments, applications, requests] = await Promise.all([
        db.cpEnvironment.findMany({ where: { organizationId, projectId: { in: ids } }, select: { projectId: true, kind: true, status: true } }),
        db.cpApplication.groupBy({ by: ["projectId"], where: { organizationId, projectId: { in: ids }, status: "active" }, _count: { _all: true } }),
        db.cpUsageRecord.groupBy({ by: ["projectId"], where: { organizationId, projectId: { in: ids }, createdAt: { gte: since } }, _count: { _all: true } }),
      ]);
      const countFor = (groups: { projectId: string; _count: { _all: number } }[], projectId: string) =>
        groups.find((group) => group.projectId === projectId)?._count._all ?? 0;
      return {
        items: items.map((project) => ({
          ...project,
          summary: {
            environments: environments
              .filter((environment) => environment.projectId === project.id)
              .map(({ kind, status }) => ({ kind, status }))
              .sort((left, right) => left.kind.localeCompare(right.kind)),
            applications: countFor(applications, project.id),
            requests24h: countFor(requests, project.id),
          },
        })),
        nextCursor,
      };
    });
  }

  async getProject(organizationId: string, projectId: string) {
    const { project, environments, capabilities } = await this.tenant(organizationId, async (db) => {
      const project = await db.cpProject.findFirst({ where: { id: projectId, organizationId } });
      if (!project) throw new NotFoundError(`Project '${projectId}' was not found`);
      const environments = await db.cpEnvironment.findMany({
        where: { organizationId, projectId },
        orderBy: { kind: "desc" },
      });
      const capabilities = await db.cpCapabilityInstallation.findMany({
        where: { organizationId, projectId },
      });
      return { project, environments, capabilities };
    });
    return {
      ...project,
      environments: environments.map((environment) => ({
        id: environment.id,
        kind: environment.kind,
        status: environment.status,
        capabilities: capabilities
          .filter((installation) => installation.environmentId === environment.id)
          .map(({ capability, status }) => ({ capability, status })),
      })),
    };
  }

  async setCapability(scope: EnvironmentScope, capability: string, enabled: boolean, actor: string, authorizeChange?: (previous: boolean) => void) {
    if (!isKnownCapability(capability)) throw new NotFoundError(`Capability '${capability}' is not available`);
    const status = enabled ? "enabled" : "disabled";
    const { installation } = await this.tenant(scope.organizationId, async (db) => {
      const environment = await this.resolveEnvironment(db, scope);
      if (capability === "payments") {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`apicenter:payments-capability:${environment.id}`}, 0))`;
      }
      if (authorizeChange) {
        const previous = await db.cpCapabilityInstallation.findFirst({
          where: { organizationId: scope.organizationId, environmentId: environment.id, capability }, select: { status: true },
        });
        authorizeChange(previous?.status === "enabled");
      }
      if (capability === "payments" && enabled) assertMerchantBinding(scope.organizationId);
      const installation = await db.cpCapabilityInstallation.upsert({
      where: { environmentId_capability: { environmentId: environment.id, capability } },
      create: {
        organizationId: environment.organizationId,
        projectId: environment.projectId,
        environmentId: environment.id,
        capability,
        status,
        createdBy: actor,
      },
      update: { status },
      });
      await this.recordAudit(db, scope, `control_plane.capability.${status}`, actor, "cp_capability", `${environment.id}:${capability}`, environment.kind, {
        projectId: environment.projectId,
      });
      return { installation };
    });
    return { capability: installation.capability, status: installation.status };
  }

  async createApplication(scope: EnvironmentScope, input: { slug: string; name: string }, actor: string) {
    const application = await uniqueOrConflict(`Application slug '${input.slug}' is already used in this environment`, () =>
      this.tenant(scope.organizationId, async (db) => {
        const environment = await this.resolveEnvironment(db, scope);
        const application = await db.cpApplication.create({
        data: {
          id: newResourceId("app"),
          organizationId: environment.organizationId,
          projectId: environment.projectId,
          environmentId: environment.id,
          slug: input.slug,
          name: input.name,
          createdBy: actor,
        },
        });
        await this.recordAudit(db, scope, "control_plane.application.created", actor, "cp_application", application.id, environment.kind, {
          projectId: environment.projectId,
          slug: application.slug,
        });
        return application;
      }),
    );
    return toApplicationView(application);
  }

  async listApplications(scope: EnvironmentScope, page: PageQuery) {
    const { applications, credentials, grants, nextCursor } = await this.tenant(scope.organizationId, async (db) => {
      const environment = await this.resolveEnvironment(db, scope);
      const where = { environmentId: environment.id, projectId: environment.projectId, organizationId: environment.organizationId };
      const rows = await db.cpApplication.findMany({
        where: { ...where, ...afterCreatedAt(page.after) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: page.limit + 1,
      });
      const { items: applications, nextCursor } = pageFrom(rows, page.limit, (application) => [application.createdAt.toISOString(), application.id]);
      const listed = { ...where, applicationId: { in: applications.map((application) => application.id) }, status: "active" };
      const [credentials, grants] = await Promise.all([
        db.cpCredential.findMany({ where: listed, select: { applicationId: true, lastUsedAt: true } }),
        db.cpApplicationGrant.findMany({ where: listed, select: { applicationId: true, targetKind: true, targetId: true } }),
      ]);
      return { applications, credentials, grants, nextCursor };
    });
    const items = applications.map((application) => {
      const keys = credentials.filter((credential) => credential.applicationId === application.id);
      const granted = grants.filter((grant) => grant.applicationId === application.id);
      const lastUsed = keys.reduce<Date | null>((latest, key) => (key.lastUsedAt && (!latest || key.lastUsedAt > latest) ? key.lastUsedAt : latest), null);
      return {
        ...toApplicationView(application),
        activeKeys: keys.length,
        activeGrants: granted.length,
        capabilities: [...new Set(granted.filter((grant) => grant.targetKind === "capability").map((grant) => grant.targetId))].sort(),
        lastUsedAt: lastUsed?.toISOString() ?? null,
      };
    });
    return { items, nextCursor };
  }

  async grant(scope: EnvironmentScope, applicationId: string, input: { capability: string; action: string }, actor: string) {
    if (!isCatalogedAction(input.capability, input.action)) {
      throw new ValidationError(`'${input.action}' is not an action of capability '${input.capability}'`);
    }
    const target = { targetKind: "capability", targetId: input.capability, action: input.action };
    const outcome = await uniqueOrConflict("This action is already granted", () =>
      this.tenant(scope.organizationId, async (db) => {
        const application = await this.resolveApplication(db, scope, applicationId);
        const existing = await db.cpApplicationGrant.findFirst({
          where: { applicationId: application.id, ...target, status: "active" },
        });
        if (existing) return { grant: existing, created: false };
        const grant = await db.cpApplicationGrant.create({
          data: {
            id: newResourceId("grt"),
            organizationId: application.organizationId,
            projectId: application.projectId,
            environmentId: application.environmentId,
            applicationId: application.id,
            ...target,
            createdBy: actor,
          },
        });
        await db.cpApplication.update({ where: { id: application.id }, data: { authorizationVersion: { increment: 1 } } });
        await this.recordAudit(db, scope, "control_plane.grant.created", actor, "cp_application_grant", grant.id, scope.environmentKind, {
          applicationId,
          action: grant.action,
        });
        return { grant, created: true };
      }),
    );
    return toGrantView(outcome.grant);
  }

  async listGrants(scope: EnvironmentScope, applicationId: string, page: PageQuery) {
    const rows = await this.tenant(scope.organizationId, async (db) => {
      const application = await this.resolveApplication(db, scope, applicationId);
      return db.cpApplicationGrant.findMany({
        where: {
          applicationId: application.id,
          environmentId: application.environmentId,
          organizationId: application.organizationId,
          ...afterCreatedAt(page.after),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: page.limit + 1,
      });
    });
    const { items, nextCursor } = pageFrom(rows, page.limit, (grant) => [grant.createdAt.toISOString(), grant.id]);
    return { items: items.map(toGrantView), nextCursor };
  }

  async revokeGrant(scope: EnvironmentScope, applicationId: string, grantId: string, actor: string) {
    const outcome = await this.tenant(scope.organizationId, async (db) => {
      const application = await this.resolveApplication(db, scope, applicationId);
      const grant = await db.cpApplicationGrant.findFirst({
        where: { id: grantId, applicationId: application.id, organizationId: application.organizationId },
      });
      if (!grant) throw new NotFoundError(`Grant '${grantId}' was not found`);
      if (grant.status === "revoked") return { grant, changed: false };
      const updated = await db.cpApplicationGrant.update({
        where: { id: grant.id },
        data: { status: "revoked", revokedAt: new Date(), revokedBy: actor },
      });
      await db.cpApplication.update({ where: { id: application.id }, data: { authorizationVersion: { increment: 1 } } });
      await this.recordAudit(db, scope, "control_plane.grant.revoked", actor, "cp_application_grant", grantId, scope.environmentKind, {
        applicationId,
        action: updated.action,
      });
      return { grant: updated, changed: true };
    });
    return toGrantView(outcome.grant);
  }

  async issueCredential(
    scope: EnvironmentScope,
    applicationId: string,
    input: { operationId: string; expiresInDays?: number },
    actor: string,
  ) {
    const lifetimeDays = input.expiresInDays ?? DEFAULT_CREDENTIAL_LIFETIME_DAYS;
    const generated = generateApplicationCredential(scope.environmentKind);
    const credentialId = newResourceId("crd");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + lifetimeDays * 24 * 60 * 60 * 1000);

    const outcome = await this.tenant(scope.organizationId, async (db) => {
      const environment = await this.resolveEnvironment(db, scope);
      if (environment.status === "suspended") {
        throw new AppError(`The ${environment.kind} environment is suspended; resume it before issuing keys`, 409, "ENVIRONMENT_SUSPENDED");
      }
      if (environment.kind === "live" && environment.status !== "active") {
        throw new AppError("The live environment must be activated before live credentials can be issued", 409, "LIVE_ENVIRONMENT_NOT_ACTIVE");
      }
      const application = await this.resolveApplication(db, scope, applicationId);
      if (application.status !== "active") throw new AppError("Application is not active", 409, "APPLICATION_INACTIVE");
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ action: "issue", organizationId: application.organizationId, applicationId: application.id, lifetimeDays }))
        .digest("hex");

      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.operationId}, 0))`;
      const receipt = await db.cpCredentialOperation.findUnique({ where: { operationId: input.operationId } });
      if (receipt) {
        return receipt.fingerprint === fingerprint
          ? ({ kind: "replayed", credentialId: receipt.credentialId } as const)
          : ({ kind: "mismatch" } as const);
      }
      await db.cpCredential.create({
        data: {
          id: credentialId,
          organizationId: application.organizationId,
          projectId: application.projectId,
          environmentId: application.environmentId,
          applicationId: application.id,
          environmentKind: scope.environmentKind,
          lookupPrefix: generated.lookupPrefix,
          verifierSha256: generated.verifierSha256,
          expiresAt,
          createdBy: actor,
          createdAt: now,
        },
      });
      await db.cpCredentialOperation.create({
        data: { operationId: input.operationId, organizationId: application.organizationId, applicationId: application.id, fingerprint, credentialId },
      });
      await this.recordAudit(db, scope, "control_plane.credential.issued", actor, "cp_credential", credentialId, scope.environmentKind, {
        applicationId,
        lookupPrefix: generated.lookupPrefix,
        expiresAt: expiresAt.toISOString(),
      });
      return { kind: "issued" } as const;
    });

    if (outcome.kind === "mismatch") {
      throw new AppError("This operationId was already used for a different request", 409, "CREDENTIAL_OPERATION_MISMATCH");
    }
    if (outcome.kind === "replayed") {
      throw new AppError(
        `Credential ${outcome.credentialId} was already issued for this operationId; its secret cannot be shown again`,
        409,
        "CREDENTIAL_ALREADY_ISSUED",
      );
    }

    return {
      id: credentialId,
      applicationId,
      environment: scope.environmentKind,
      lookupPrefix: generated.lookupPrefix,
      expiresAt: expiresAt.toISOString(),
      secret: generated.plaintext,
    };
  }

  async listCredentials(scope: EnvironmentScope, applicationId: string, page: PageQuery) {
    const credentials = await this.tenant(scope.organizationId, async (db) => {
      const application = await this.resolveApplication(db, scope, applicationId);
      return db.cpCredential.findMany({
        where: { applicationId: application.id, environmentId: application.environmentId, organizationId: application.organizationId, ...afterCreatedAt(page.after) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: page.limit + 1,
      });
    });
    const result = pageFrom(credentials, page.limit, (credential) => [credential.createdAt.toISOString(), credential.id]);
    return { items: result.items.map(toCredentialView), nextCursor: result.nextCursor };
  }

  async revokeCredential(scope: EnvironmentScope, applicationId: string, credentialId: string, reason: string, actor: string) {
    const outcome = await this.tenant(scope.organizationId, async (db) => {
      const application = await this.resolveApplication(db, scope, applicationId);
      const credential = await db.cpCredential.findFirst({
        where: { id: credentialId, applicationId: application.id, organizationId: application.organizationId },
      });
      if (!credential) throw new NotFoundError(`Credential '${credentialId}' was not found`);
      if (credential.status === "revoked") return { credential, changed: false };
      const revoked = await db.cpCredential.update({
        where: { id: credential.id },
        data: { status: "revoked", revokedAt: new Date(), revokedBy: actor, revokedReason: reason },
      });
      await this.recordAudit(db, scope, "control_plane.credential.revoked", actor, "cp_credential", credentialId, scope.environmentKind, {
        applicationId,
        reason,
      });
      return { credential: revoked, changed: true };
    });
    return toCredentialView(outcome.credential);
  }

  private tenant<T>(organizationId: string, work: (db: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, { organizationId }, work);
  }

  private async resolveEnvironment(db: TenantDb, scope: EnvironmentScope): Promise<ScopedEnvironment> {
    const environment = await db.cpEnvironment.findFirst({
      where: { organizationId: scope.organizationId, projectId: scope.projectId, kind: scope.environmentKind },
    });
    if (!environment) {
      throw new NotFoundError(`Project '${scope.projectId}' has no ${scope.environmentKind} environment`);
    }
    return { ...environment, kind: environment.kind as EnvironmentKind };
  }

  private async resolveApplication(db: TenantDb, scope: EnvironmentScope, applicationId: string) {
    const environment = await this.resolveEnvironment(db, scope);
    const application = await db.cpApplication.findFirst({
      where: { id: applicationId, environmentId: environment.id, projectId: environment.projectId, organizationId: environment.organizationId },
    });
    if (!application) throw new NotFoundError(`Application '${applicationId}' was not found in this environment`);
    return application;
  }

  private recordAudit(
    db: TenantDb,
    owner: { organizationId: string; projectId?: string },
    type: string,
    actor: string,
    resourceType: string,
    resourceId: string,
    environment: string,
    payload: Record<string, unknown>,
  ) {
    return recordControlPlaneAudit(this.audit, db, {
      type,
      actor,
      actionFamily: type.includes("credential") ? "secret" : "registration",
      organizationId: owner.organizationId,
      projectId: owner.projectId,
      resourceType,
      resourceId,
      environment,
      payload,
    });
  }

}

function toApplicationView(application: {
  id: string;
  slug: string;
  name: string;
  status: string;
  projectId: string;
  environmentId: string;
  createdAt: Date;
}) {
  const { id, slug, name, status, projectId, environmentId, createdAt } = application;
  return { id, slug, name, status, projectId, environmentId, createdAt };
}

function toGrantView(grant: {
  id: string;
  applicationId: string;
  targetKind: string;
  targetId: string;
  action: string;
  status: string;
  provenance: string;
  createdAt: Date;
  revokedAt: Date | null;
}) {
  const { id, applicationId, targetKind, targetId, action, status, provenance, createdAt, revokedAt } = grant;
  const target = targetKind === "api" ? { apiId: targetId } : { capability: targetId };
  return { id, applicationId, targetKind, ...target, action, status, provenance, createdAt, revokedAt };
}

function toCredentialView(credential: {
  id: string;
  applicationId: string;
  environmentKind: string;
  lookupPrefix: string;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  revokedReason: string | null;
}) {
  const { id, applicationId, environmentKind, lookupPrefix, status, expiresAt, createdAt, lastUsedAt, revokedAt, revokedReason } = credential;
  return { id, applicationId, environment: environmentKind, lookupPrefix, status, expiresAt, createdAt, lastUsedAt, revokedAt, revokedReason };
}
