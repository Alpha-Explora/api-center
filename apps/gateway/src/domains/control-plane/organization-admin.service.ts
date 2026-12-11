// Organizations, administered by platform operators: list with counts, create (optionally with a
// first owner), rename, and suspend or reactivate.
//
// Suspension is enforced elsewhere: capability-access.policy denies every application request of an
// inactive organization (ORGANIZATION_INACTIVE), project creation refuses it, and platform
// operators' organization switcher lists only active organizations.
//
// Suspension stops traffic, not administration, by design: members of a suspended organization keep
// console access and can still change members, keys, quotas and settings (other than creating
// projects), so they can fix whatever led to the suspension before an operator reactivates it.
// Nothing they change takes effect for applications until then.

import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "@database/prisma.service";
import { AuditEventsService } from "@audit/audit-events.service";
import { AppError, ConflictError, NotFoundError } from "@shared/errors";
import { withTenant, type TenantDb } from "./tenant-transaction";
import { recordControlPlaneAudit, uniqueOrConflict } from "./control-plane-audit";
import { pageFrom, type Page, type PageQuery } from "./list-page";

export type OrganizationStatus = "active" | "suspended";

export interface OrganizationSummary {
  id: string;
  slug: string;
  name: string;
  status: string;
  createdAt: Date;
  projectCount: number;
  memberCount: number;
}

@Injectable()
export class OrganizationAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditEventsService,
  ) {}

  /** A page of organizations by name, each with its project and member counts. */
  async list(page: PageQuery): Promise<Page<OrganizationSummary>> {
    return withTenant(this.prisma, "platform", async (db) => {
      const rows = await db.organization.findMany({
        where: afterName(page.after),
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: page.limit + 1,
      });
      const { items: organizations, nextCursor } = pageFrom(rows, page.limit, (row) => [row.name, row.id]);
      const ids = organizations.map((organization) => organization.id);
      if (ids.length === 0) return { items: [], nextCursor };
      // Counted in the database, for this page's organizations only.
      const projects = await db.cpProject.groupBy({ by: ["organizationId"], where: { organizationId: { in: ids } }, _count: { _all: true } });
      const members = await db.organizationMember.groupBy({ by: ["organizationId"], where: { organizationId: { in: ids } }, _count: { _all: true } });
      const projectCounts = new Map(projects.map((row) => [row.organizationId, row._count._all]));
      const memberCounts = new Map(members.map((row) => [row.organizationId, row._count._all]));
      return {
        items: organizations.map((organization) => ({
          id: organization.id,
          slug: organization.slug,
          name: organization.name,
          status: organization.status,
          createdAt: organization.createdAt,
          projectCount: projectCounts.get(organization.id) ?? 0,
          memberCount: memberCounts.get(organization.id) ?? 0,
        })),
        nextCursor,
      };
    });
  }

  /** Creates an active organization; with an owner email, that person becomes its first owner. */
  async create(input: { name: string; slug: string; ownerEmail?: string }, actor: string) {
    const organization = await uniqueOrConflict(`Organization slug '${input.slug}' is already used`, () =>
      withTenant(this.prisma, "platform", async (db) => {
        await assertSlugFree(db, input.slug);
        const created = await db.organization.create({ data: { id: randomUUID(), slug: input.slug, name: input.name, status: "active" } });
        await this.recordAudit(db, created.id, "control_plane.organization.created", actor, created.id, {
          slug: created.slug,
          name: created.name,
          ownerEmail: input.ownerEmail ?? null,
        });
        if (input.ownerEmail) {
          await db.organizationMember.create({ data: { organizationId: created.id, email: input.ownerEmail, role: "owner", createdBy: actor } });
          await this.recordAudit(db, created.id, "control_plane.member.set", actor, `${created.id}:${input.ownerEmail}`, { role: "owner", previousRole: null });
        }
        return created;
      }),
    );
    return view(organization);
  }

  async rename(organizationId: string, input: { name?: string; slug?: string }, actor: string) {
    const after = await uniqueOrConflict(`Organization slug '${input.slug ?? ""}' is already used`, () =>
      withTenant(this.prisma, "platform", async (db) => {
        const current = await requireOrganization(db, organizationId);
        if (input.slug && input.slug !== current.slug) await assertSlugFree(db, input.slug);
        const updated = await db.organization.update({
          where: { id: organizationId },
          data: { ...(input.name ? { name: input.name } : {}), ...(input.slug ? { slug: input.slug } : {}) },
        });
        await this.recordAudit(db, organizationId, "control_plane.organization.renamed", actor, organizationId, {
          before: { name: current.name, slug: current.slug },
          after: { name: updated.name, slug: updated.slug },
        });
        return updated;
      }),
    );
    return view(after);
  }

  /** Idempotent: setting the current status changes nothing and records nothing. */
  async setStatus(organizationId: string, status: OrganizationStatus, actor: string) {
    const organization = await withTenant(this.prisma, "platform", async (db) => {
      const current = await requireOrganization(db, organizationId);
      if (current.status !== "active" && current.status !== "suspended") {
        throw new AppError(`Organization is ${current.status}; only active and suspended organizations can change status`, 409, "ORGANIZATION_STATUS_FIXED");
      }
      if (current.status === status) return current;
      const updated = await db.organization.update({ where: { id: organizationId }, data: { status } });
      await this.recordAudit(
        db,
        organizationId,
        status === "suspended" ? "control_plane.organization.suspended" : "control_plane.organization.reactivated",
        actor,
        organizationId,
        { previousStatus: current.status, status },
        status === "suspended" ? "warning" : "info",
      );
      return updated;
    });
    return view(organization);
  }

  private recordAudit(
    db: TenantDb,
    organizationId: string,
    type: string,
    actor: string,
    resourceId: string,
    payload: Record<string, unknown>,
    severity: "info" | "warning" = "info",
  ) {
    return recordControlPlaneAudit(this.audit, db, {
      type,
      actor,
      actionFamily: "registration",
      organizationId,
      resourceType: type.split(".")[1],
      resourceId,
      severity,
      payload,
    });
  }

}

/** Rows after `(name, id)` in ascending order, for `orderBy: [{ name: "asc" }, { id: "asc" }]`. */
function afterName(after: string[] | undefined): Record<string, unknown> {
  if (!after) return {};
  const [name, id] = after;
  return { OR: [{ name: { gt: name } }, { name, id: { gt: id } }] };
}

function view(organization: { id: string; slug: string; name: string; status: string; createdAt: Date }) {
  return { id: organization.id, slug: organization.slug, name: organization.name, status: organization.status, createdAt: organization.createdAt };
}

async function requireOrganization(db: TenantDb, organizationId: string) {
  const organization = await db.organization.findUnique({ where: { id: organizationId } });
  if (!organization) throw new NotFoundError(`Organization '${organizationId}' was not found`);
  return organization;
}

async function assertSlugFree(db: TenantDb, slug: string) {
  if (await db.organization.findUnique({ where: { slug } })) throw new ConflictError(`Organization slug '${slug}' is already used`);
}
