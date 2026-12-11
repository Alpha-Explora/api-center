// Plans, request budgets and usage for application requests.
//
// reserve() runs in one tenant transaction: it records the request key (a repeat is admitted
// without counting again), then increments every applicable budget with a conditional upsert. Any
// full budget aborts the transaction, so no budget is charged for a rejected request.

import { Injectable, Logger } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { PrismaService } from "@database/prisma.service";
import { AuditEventsService } from "@audit/audit-events.service";
import { AppError, NotFoundError, ValidationError } from "@shared/errors";
import { isKnownCapability } from "./capability-catalog";
import { composeBudgets, listPlans, planAllowsLive, testDefaultDailyRequests, windowStart, type Budget } from "./quota-budgets";
import { withTenant, type TenantDb } from "./tenant-transaction";
import { recordControlPlaneAudit } from "./control-plane-audit";
import type { ApplicationIdentity, EnvironmentKind } from "./control-plane.types";
import type { EnvironmentScope } from "./control-plane-admin.service";

const MAX_COUNT = 2_147_483_647;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function newId(prefix: "ent" | "qp"): string {
  let out = "";
  while (out.length < 24) {
    for (const byte of randomBytes(48)) {
      if (byte < 252) out += ALPHABET[byte % 36];
      if (out.length === 24) break;
    }
  }
  return `${prefix}_${out}`;
}

/** 429 for an application request that would exceed a budget. The proxy sends Retry-After. */
export class RequestBudgetExhaustedError extends AppError {
  constructor(
    readonly budget: Budget,
    readonly retryAfterSeconds: number,
  ) {
    super(
      `The ${budget.source} request budget (${budget.limit} per ${budget.windowSeconds}s) is exhausted; retry after ${retryAfterSeconds}s`,
      429,
      "QUOTA_EXCEEDED",
    );
  }
}

export interface QuotaPolicyInput {
  environmentKind: EnvironmentKind;
  capability?: string;
  windowSeconds: number;
  maxRequests: number;
  mode: "observe" | "enforce";
}

/** Fields of an existing policy that can change. `capability: null` widens it to every capability. */
export interface QuotaPolicyChange {
  capability?: string | null;
  windowSeconds?: number;
  maxRequests?: number;
  mode?: "observe" | "enforce";
}

/** Deleted policies are kept for the audit trail and counters but are otherwise invisible. */
const NOT_DELETED = { not: "deleted" } as const;

@Injectable()
export class QuotaService {
  private readonly logger = new Logger(QuotaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditEventsService,
  ) {}

  listPlans() {
    return listPlans();
  }

  // ── Request path ─────────────────────────────────────────────────────────

  async reserve(identity: ApplicationIdentity, capability: string, action: string, requestKey: string, now = new Date()): Promise<{ counted: boolean }> {
    const { organizationId } = identity;
    return withTenant(this.prisma, { organizationId }, async (db) => {
      const recorded = await db.cpUsageRecord.createMany({
        data: [
          {
            organizationId,
            requestKey,
            projectId: identity.projectId,
            environmentId: identity.environmentId,
            applicationId: identity.applicationId,
            capability,
            action,
          },
        ],
        skipDuplicates: true,
      });
      if (recorded.count === 0) return { counted: false };

      const budgets = await this.budgetsFor(db, identity, capability);
      for (const budget of budgets) {
        const start = windowStart(now, budget.windowSeconds);
        const limit = budget.mode === "enforce" ? budget.limit : MAX_COUNT;
        const rows = await db.$queryRaw<{ request_count: number }[]>`
          INSERT INTO apic_catalog.cp_quota_counters (organization_id, budget_key, window_start, request_count)
          VALUES (${organizationId}::uuid, ${budget.key}, ${start}, 1)
          ON CONFLICT (budget_key, window_start)
          DO UPDATE SET request_count = cp_quota_counters.request_count + 1
          WHERE cp_quota_counters.request_count < ${limit}
          RETURNING request_count`;
        if (rows.length === 0) {
          const retryAfterSeconds = Math.max(1, Math.ceil((start.getTime() + budget.windowSeconds * 1000 - now.getTime()) / 1000));
          throw new RequestBudgetExhaustedError(budget, retryAfterSeconds);
        }
      }
      return { counted: true };
    });
  }

  /** Records how an admitted request ended. Advisory; never fails the request. */
  async complete(identity: ApplicationIdentity, requestKey: string, statusCode: number): Promise<void> {
    try {
      await withTenant(this.prisma, { organizationId: identity.organizationId }, (db) =>
        db.cpUsageRecord.updateMany({
          where: { organizationId: identity.organizationId, requestKey, outcome: "admitted" },
          data: { outcome: statusCode < 500 ? "completed" : "failed", statusCode, completedAt: new Date() },
        }),
      );
    } catch (error) {
      // Usage outcomes are reporting data: a failure is logged and never fails the request.
      this.logger.warn(`Usage outcome for ${requestKey} was not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async budgetsFor(db: TenantDb, identity: ApplicationIdentity, capability: string): Promise<Budget[]> {
    const entitlement = await db.cpEntitlement.findFirst({
      where: { organizationId: identity.organizationId, environmentId: identity.environmentId, status: "active" },
    });
    const projectPolicies = await db.cpQuotaPolicy.findMany({
      where: {
        organizationId: identity.organizationId,
        scope: "project",
        projectId: identity.projectId,
        environmentKind: identity.environmentKind,
        status: "active",
      },
    });
    const covering = await db.cpQuotaPolicyProject.findMany({
      where: { organizationId: identity.organizationId, projectId: identity.projectId },
      select: { policyId: true },
    });
    const sharedPolicies = covering.length
      ? await db.cpQuotaPolicy.findMany({
          where: {
            organizationId: identity.organizationId,
            scope: "shared",
            environmentKind: identity.environmentKind,
            status: "active",
            id: { in: covering.map((row) => row.policyId) },
          },
        })
      : [];

    const composition = composeBudgets({
      environment: { id: identity.environmentId, kind: identity.environmentKind },
      capability,
      planKey: entitlement?.planKey,
      policies: [...projectPolicies, ...sharedPolicies],
      testDailyRequests: testDefaultDailyRequests(),
    });
    if (!composition.ok) {
      throw new AppError(
        composition.code === "LIVE_PLAN_REQUIRED"
          ? "Live requests need a plan assigned to the live environment"
          : "The environment's plan does not allow these requests",
        403,
        composition.code,
      );
    }
    return composition.budgets;
  }

  // ── Administration ───────────────────────────────────────────────────────

  async assignPlan(scope: EnvironmentScope, planKey: string, actor: string, authorizeChange?: (previous: string | null) => void) {
    if (!listPlans().some((plan) => plan.planKey === planKey)) throw new ValidationError(`Plan '${planKey}' does not exist`);
    if (scope.environmentKind === "live" && !planAllowsLive(planKey)) {
      throw new AppError(`Plan '${planKey}' is test-only`, 409, "PLAN_NOT_AVAILABLE");
    }
    const entitlement = await withTenant(this.prisma, { organizationId: scope.organizationId }, async (db) => {
      const environment = await requireEnvironment(db, scope);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`apicenter:plan:${environment.id}`}, 0))`;
      if (authorizeChange) {
        const previous = await db.cpEntitlement.findFirst({
          where: { organizationId: scope.organizationId, environmentId: environment.id, status: "active" }, select: { planKey: true },
        });
        authorizeChange(previous?.planKey ?? null);
      }
      await db.cpEntitlement.updateMany({
        where: { organizationId: scope.organizationId, environmentId: environment.id, status: "active" },
        data: { status: "archived", archivedAt: new Date() },
      });
      const created = await db.cpEntitlement.create({
        data: {
          id: newId("ent"),
          organizationId: scope.organizationId,
          projectId: scope.projectId,
          environmentId: environment.id,
          planKey,
          assignedBy: actor,
        },
      });
      await this.recordAudit(db, scope, "control_plane.plan.assigned", actor, created.id, scope.environmentKind, { projectId: scope.projectId, planKey });
      return created;
    });
    return entitlement;
  }

  async currentPlan(scope: EnvironmentScope) {
    return withTenant(this.prisma, { organizationId: scope.organizationId }, async (db) => {
      const environment = await requireEnvironment(db, scope);
      return db.cpEntitlement.findFirst({ where: { organizationId: scope.organizationId, environmentId: environment.id, status: "active" } });
    });
  }

  async createProjectPolicy(organizationId: string, projectId: string, input: QuotaPolicyInput, actor: string,
    createdLevel: "organization" | "project" = "project") {
    return this.createPolicy(organizationId, { scope: "project", projectId }, input, actor, createdLevel);
  }

  /** A shared ceiling applies only to the projects listed, never to the whole organization implicitly. */
  async createSharedPolicy(organizationId: string, projectIds: string[], input: QuotaPolicyInput, actor: string) {
    return this.createPolicy(organizationId, { scope: "shared", projectIds }, input, actor, "organization");
  }

  async listPolicies(organizationId: string, projectId?: string) {
    return withTenant(this.prisma, { organizationId }, async (db) => {
      const covered = await db.cpQuotaPolicyProject.findMany({ where: { organizationId } });
      const policies = await db.cpQuotaPolicy.findMany({ where: { organizationId, status: NOT_DELETED }, orderBy: { createdAt: "asc" } });
      return policies
        .map((policy) => ({
          ...policy,
          coveredProjectIds: covered.filter((row) => row.policyId === policy.id).map((row) => row.projectId),
        }))
        .filter((policy) => !projectId || policy.projectId === projectId || policy.coveredProjectIds.includes(projectId));
    });
  }

  async policyProject(organizationId: string, policyId: string) {
    return withTenant(this.prisma, { organizationId }, async (db) => {
      const policy = await db.cpQuotaPolicy.findFirst({ where: { id: policyId, organizationId, status: NOT_DELETED } });
      if (!policy) throw new NotFoundError(`Quota policy '${policyId}' was not found`);
      return policy;
    });
  }

  async setPolicyStatus(organizationId: string, policyId: string, status: "active" | "disabled", actor: string) {
    const policy = await withTenant(this.prisma, { organizationId }, async (db) => {
      const existing = await db.cpQuotaPolicy.findFirst({ where: { id: policyId, organizationId, status: NOT_DELETED } });
      if (!existing) throw new NotFoundError(`Quota policy '${policyId}' was not found`);
      const updated = await db.cpQuotaPolicy.update({ where: { id: policyId }, data: { status } });
      await this.recordAudit(db, { organizationId, projectId: updated.projectId ?? undefined }, `control_plane.quota.${status}`, actor, policyId, updated.environmentKind, {});
      return updated;
    });
    return policy;
  }

  /**
   * Changes a policy's limits in place. A new limit applies to requests already counted in the
   * current window. A new window length starts a fresh count, because the budget key names the
   * length (policyBudgetKey). The audit event records the values before and after.
   */
  async updatePolicy(organizationId: string, policyId: string, change: QuotaPolicyChange, actor: string) {
    if (change.capability && !isKnownCapability(change.capability)) throw new ValidationError(`Capability '${change.capability}' does not exist`);
    return withTenant(this.prisma, { organizationId }, async (db) => {
      const existing = await db.cpQuotaPolicy.findFirst({ where: { id: policyId, organizationId, status: NOT_DELETED } });
      if (!existing) throw new NotFoundError(`Quota policy '${policyId}' was not found`);
      const updated = await db.cpQuotaPolicy.update({
        where: { id: policyId },
        data: { ...change, updatedAt: new Date(), updatedBy: actor },
      });
      const fields = Object.keys(change) as Array<keyof QuotaPolicyChange>;
      await this.recordAudit(db, { organizationId, projectId: updated.projectId ?? undefined }, "control_plane.quota.updated", actor, policyId, updated.environmentKind, {
        before: Object.fromEntries(fields.map((field) => [field, existing[field]])),
        after: Object.fromEntries(fields.map((field) => [field, updated[field]])),
      });
      return updated;
    });
  }

  /**
   * Soft-deletes a policy: it stops applying at once and leaves every list, while the row stays so
   * audit events and counters still name a real policy. A deleted policy cannot be restored.
   */
  async deletePolicy(organizationId: string, policyId: string, actor: string) {
    await withTenant(this.prisma, { organizationId }, async (db) => {
      const existing = await db.cpQuotaPolicy.findFirst({ where: { id: policyId, organizationId, status: NOT_DELETED } });
      if (!existing) throw new NotFoundError(`Quota policy '${policyId}' was not found`);
      const policy = await db.cpQuotaPolicy.update({ where: { id: policyId }, data: { status: "deleted", deletedAt: new Date(), deletedBy: actor } });
      await this.recordAudit(db, { organizationId, projectId: policy.projectId ?? undefined }, "control_plane.quota.deleted", actor, policyId, policy.environmentKind, {
        scope: policy.scope,
        capability: policy.capability,
        windowSeconds: policy.windowSeconds,
        maxRequests: policy.maxRequests,
        mode: policy.mode,
      });
    });
    return { id: policyId, deleted: true };
  }

  async usageSummary(scope: EnvironmentScope, since: Date) {
    return withTenant(this.prisma, { organizationId: scope.organizationId }, async (db) => {
      const environment = await requireEnvironment(db, scope);
      // Counted in the database: a busy environment has far more rows than one transaction should carry.
      const groups = await db.cpUsageRecord.groupBy({
        by: ["applicationId", "capability", "action", "outcome"],
        where: { organizationId: scope.organizationId, environmentId: environment.id, createdAt: { gte: since } },
        _count: { _all: true },
      });
      const totals = new Map<string, { applicationId: string; capability: string; action: string; admitted: number; completed: number; failed: number }>();
      let requests = 0;
      for (const group of groups) {
        const key = `${group.applicationId}|${group.action}`;
        const entry = totals.get(key) ?? { applicationId: group.applicationId, capability: group.capability, action: group.action, admitted: 0, completed: 0, failed: 0 };
        entry[group.outcome as "admitted" | "completed" | "failed"] += group._count._all;
        requests += group._count._all;
        totals.set(key, entry);
      }
      return { since: since.toISOString(), requests, byApplicationAction: [...totals.values()] };
    });
  }

  private async createPolicy(
    organizationId: string,
    target: { scope: "project"; projectId: string } | { scope: "shared"; projectIds: string[] },
    input: QuotaPolicyInput,
    actor: string,
    createdLevel: "organization" | "project",
  ) {
    if (input.capability && !isKnownCapability(input.capability)) throw new ValidationError(`Capability '${input.capability}' does not exist`);
    const policy = await withTenant(this.prisma, { organizationId }, async (db) => {
      const projectIds = target.scope === "project" ? [target.projectId] : target.projectIds;
      const found = await db.cpProject.count({ where: { organizationId, id: { in: projectIds } } });
      if (found !== new Set(projectIds).size) throw new NotFoundError("One or more projects were not found");
      const created = await db.cpQuotaPolicy.create({
        data: {
          id: newId("qp"),
          organizationId,
          scope: target.scope,
          projectId: target.scope === "project" ? target.projectId : null,
          environmentKind: input.environmentKind,
          capability: input.capability ?? null,
          windowSeconds: input.windowSeconds,
          maxRequests: input.maxRequests,
          mode: input.mode,
          createdLevel,
          createdBy: actor,
        },
      });
      if (target.scope === "shared") {
        await db.cpQuotaPolicyProject.createMany({
          data: [...new Set(target.projectIds)].map((projectId) => ({ organizationId, policyId: created.id, projectId })),
        });
      }
      await this.recordAudit(db, { organizationId, projectId: created.projectId ?? undefined }, "control_plane.quota.created", actor, created.id, input.environmentKind, { scope: target.scope, ...input });
      return created;
    });
    return policy;
  }

  private recordAudit(db: TenantDb, owner: { organizationId: string; projectId?: string }, type: string, actor: string, resourceId: string, environment: string, payload: Record<string, unknown>) {
    return recordControlPlaneAudit(this.audit, db, {
      type,
      actor,
      actionFamily: type.includes(".plan.") ? "plan" : "quota",
      organizationId: owner.organizationId,
      projectId: owner.projectId,
      resourceType: type.split(".")[1],
      resourceId,
      environment,
      payload,
    });
  }

}

async function requireEnvironment(db: TenantDb, scope: EnvironmentScope) {
  const environment = await db.cpEnvironment.findFirst({
    where: { organizationId: scope.organizationId, projectId: scope.projectId, kind: scope.environmentKind },
  });
  if (!environment) throw new NotFoundError(`Project '${scope.projectId}' has no ${scope.environmentKind} environment`);
  return environment;
}
