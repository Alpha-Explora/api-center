// Loads feature, live activation and API access requests for one organization or for the platform.

import { Injectable } from "@nestjs/common";
import { PrismaService } from "@database/prisma.service";
import { ApprovalRequestService } from "@approvals/approval-request.service";
import { buildApprovalItems, type ApprovalItem } from "./approvals-queue";
import { withTenant, type TenantScope } from "./tenant-transaction";
import { featureRequestView } from "./features/feature-request.service";

/** How far back the "recently decided" view reaches. */
export const DECIDED_WINDOW_DAYS = 30;
/**
 * The most waiting items of each kind one queue view loads, longest-waiting first, so nothing old
 * is hidden; newer ones appear as those are decided. The view sorts them newest first.
 */
export const QUEUE_PENDING_LIMIT = 500;
/** The most recently decided items of each kind one view loads. */
export const QUEUE_DECIDED_LIMIT = 200;

@Injectable()
export class ApprovalsQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalRequestService,
  ) {}

  /** Waiting items, or (`decided`) those decided in the last DECIDED_WINDOW_DAYS days. */
  async list(scope: TenantScope, state: "pending" | "decided" = "pending", now = new Date()): Promise<ApprovalItem[]> {
    const inOrganization = scope === "platform" ? {} : { organizationId: scope.organizationId };
    const since = new Date(now.getTime() - DECIDED_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const projectFields = { id: true, organizationId: true, name: true } as const;
    const loaded = await withTenant(this.prisma, scope, async (db) => {
      // An organization's activation requests are matched to its projects, so those are loaded
      // first. The platform view loads only the projects its items name, not every project.
      const organizationProjects = scope === "platform" ? undefined : await db.cpProject.findMany({ where: inOrganization, select: projectFields });
      const accessRequests = await db.cpApiAccessRequest.findMany({
        where:
          state === "pending"
            ? { ...inOrganization, status: "pending" }
            : { ...inOrganization, status: { in: ["approved", "rejected"] }, decidedAt: { gte: since } },
        orderBy: state === "pending" ? { createdAt: "asc" } : { decidedAt: "desc" },
        take: state === "pending" ? QUEUE_PENDING_LIMIT : QUEUE_DECIDED_LIMIT,
      });
      const apiIds = [...new Set(accessRequests.map((row) => row.apiId))];
      const applicationIds = [...new Set(accessRequests.map((row) => row.consumerApplicationId))];
      const apis = apiIds.length
        ? await db.cpPublishedApi.findMany({
            where: { ...inOrganization, id: { in: apiIds } },
            select: { id: true, organizationId: true, projectId: true, name: true, environmentKind: true },
          })
        : [];
      const applications = applicationIds.length
        ? await db.cpApplication.findMany({ where: { ...inOrganization, id: { in: applicationIds } }, select: { id: true, name: true } })
        : [];
      const features = await db.cpFeatureRequest.findMany({
        where: state === "pending" ? { ...inOrganization, status: { in: ["pending", "deciding"] } }
          : { ...inOrganization, status: { in: ["approved", "rejected", "cancelled"] }, decidedAt: { gte: since } },
        orderBy: state === "pending" ? { createdAt: "asc" } : { decidedAt: "desc" },
        take: state === "pending" ? QUEUE_PENDING_LIMIT : QUEUE_DECIDED_LIMIT,
      });
      return { organizationProjects, accessRequests, apis, applications, featureRequests: features.map(featureRequestView) };
    });
    const { organizationProjects, ...rows } = loaded;
    const targets = organizationProjects?.map((project) => project.id);
    const activations =
      state === "pending"
        ? await this.approvals.listPending("environment.activate_live", targets)
        : await this.approvals.listDecided("environment.activate_live", since, targets);
    const named = await withTenant(this.prisma, scope, async (db) => {
      const projectIds = [
        ...activations.map((request) => request.targetId),
        ...rows.apis.map((api) => api.projectId),
        ...rows.accessRequests.map((request) => request.consumerProjectId),
        ...rows.featureRequests.map((request) => request.projectId),
      ].filter((id): id is string => Boolean(id));
      const projects = organizationProjects
        ?? (projectIds.length ? await db.cpProject.findMany({ where: { id: { in: [...new Set(projectIds)] } }, select: projectFields }) : []);
      const organizationIds = [
        ...new Set([...projects.map((row) => row.organizationId), ...rows.accessRequests.map((row) => row.organizationId), ...rows.featureRequests.map((row) => row.organizationId)]),
      ];
      const organizations = organizationIds.length
        ? await db.organization.findMany({ where: { id: { in: organizationIds } }, select: { id: true, name: true } })
        : [];
      return { projects, organizations };
    });
    return buildApprovalItems({ ...rows, ...named, activations }, now);
  }
}
