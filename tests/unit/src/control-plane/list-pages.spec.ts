import type { PrismaService } from "../../../../apps/gateway/src/database/prisma.service";
import type { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";
import type { ConsoleRequest } from "../../../../apps/gateway/src/domains/control-plane/console-actor.guard";
import type { ConsoleActor } from "../../../../apps/gateway/src/domains/control-plane/console-access.policy";
import { consoleRoutes } from "./console-routes";
import { ControlPlaneAdminService } from "../../../../apps/gateway/src/domains/control-plane/control-plane-admin.service";
import { ConsoleAccessService } from "../../../../apps/gateway/src/domains/control-plane/console-access.service";
import { OrganizationPeopleService } from "../../../../apps/gateway/src/domains/control-plane/organization-people.service";
import { Logger } from "@nestjs/common";
import { parsePageQuery, UNPAGED_LIST_CAP } from "../../../../apps/gateway/src/domains/control-plane/list-page";
import { createFakeControlPlanePrisma } from "./fake-control-plane-prisma";
import { requiredAudit } from "./required-audit";

const ORG = "6f1c1d1e-0000-4000-8000-0000000000f9";
const platform: ConsoleActor = { kind: "platform", id: "platform" };
const req = (consoleActor: ConsoleActor) => ({ consoleActor }) as ConsoleRequest;

function setup() {
  process.env.DATABASE_URL = "postgresql://fixture:fixture@127.0.0.1:1/apicenter_test";
  const prisma = createFakeControlPlanePrisma();
  prisma.organization.rows.push({ id: ORG, status: "active" });
  const db = prisma as unknown as PrismaService;
  const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() } as unknown as AuditEventsService;
  const admin = new ControlPlaneAdminService(db, audit);
  const controller = consoleRoutes({ controlPlane: admin, access: new ConsoleAccessService(db), people: new OrganizationPeopleService(db, audit) });
  return { prisma, admin, controller };
}

/** Follows `meta.nextCursor` until the end and returns every page's items. */
async function walk<T>(fetchPage: (query: Record<string, string>) => Promise<{ data: T[]; meta: { nextCursor: string | null } }>, limit: number) {
  const pages: T[][] = [];
  let cursor: string | null = null;
  do {
    const page = await fetchPage({ limit: String(limit), ...(cursor ? { cursor } : {}) });
    pages.push(page.data);
    cursor = page.meta.nextCursor;
  } while (cursor);
  return pages;
}

describe("paged console lists", () => {
  it("pages members by email, each exactly once", async () => {
    const { prisma, controller } = setup();
    const emails = Array.from({ length: 7 }, (_, i) => `m${i}@example.test`);
    for (const email of [...emails].reverse()) {
      prisma.organizationMember.rows.push({ organizationId: ORG, email, role: "developer", status: "active", inviteExpiresAt: null, subject: null });
    }
    const pages = await walk((query) => controller.listMembers(ORG, query, req(platform)), 3);
    expect(pages.map((page) => page.length)).toEqual([3, 3, 1]);
    expect(pages.flat().map((member) => member.email)).toEqual(emails);
  });

  it("pages projects oldest first, ties broken by ID", async () => {
    const { admin, controller } = setup();
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) created.push((await admin.createProject(ORG, { slug: `p${i}`, name: `P${i}` }, "ops")).id);
    const pages = await walk((query) => controller.listProjects(ORG, query, req(platform)), 2);
    expect(pages.flat().map((project) => project.id).sort()).toEqual([...created].sort());
    expect(new Set(pages.flat().map((project) => project.id)).size).toBe(5);
  });

  it("refuses a bad limit or a forged cursor", () => {
    expect(() => parsePageQuery({ limit: "0" }, 1)).toThrow("limit must be");
    expect(() => parsePageQuery({ limit: "500" }, 1)).toThrow("limit must be");
    expect(() => parsePageQuery({ cursor: "not-a-cursor" }, 2)).toThrow("cursor is invalid");
    expect(parsePageQuery({}, 1)).toEqual({ limit: 100 });
  });
});

describe("lists that are not paged", () => {
  afterEach(() => jest.restoreAllMocks());

  it("lists at most 500 teams, applications and grants, as plain arrays, and logs the cut-off", async () => {
    expect(UNPAGED_LIST_CAP).toBe(500);
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { prisma, admin, controller } = setup();
    const total = UNPAGED_LIST_CAP + 1;
    for (let i = 0; i < total; i += 1) {
      const slug = `team-${String(i).padStart(3, "0")}`;
      prisma.cpTeam.rows.push({ id: `tm_${slug}`, organizationId: ORG, slug, name: slug, createdAt: new Date(), createdBy: "ops" });
    }
    prisma.cpTeamMember.rows.push(
      { organizationId: ORG, teamId: "tm_team-000", email: "a@example.test", createdBy: "ops" },
      { organizationId: ORG, teamId: "tm_team-500", email: "cut@example.test", createdBy: "ops" },
    );
    const project = await admin.createProject(ORG, { slug: "big", name: "Big" }, "ops");
    const scope = { organizationId: ORG, projectId: project.id, environmentKind: "test" as const };
    const first = await admin.createApplication(scope, { slug: "app-000", name: "App" }, "ops");
    await admin.grant(scope, first.id, { capability: "email", action: "email:send" }, "ops");
    const [application] = prisma.cpApplication.rows.filter((row) => row.id === first.id);
    const [grant] = prisma.cpApplicationGrant.rows.filter((row) => row.applicationId === first.id);
    for (let i = 1; i < total; i += 1) {
      const later = (row: Record<string, unknown>) => new Date((row.createdAt as Date).getTime() + i);
      prisma.cpApplication.rows.push({ ...application, id: `${first.id}-${i}`, slug: `app-${i}`, createdAt: later(application) });
      prisma.cpApplicationGrant.rows.push({ ...grant, id: `${grant.id}-${i}`, createdAt: later(grant) });
    }
    const env = { organizationId: ORG, projectId: project.id, environment: "test" };

    const teams = (await controller.listTeams(ORG, req(platform))).data;
    const applications = (await controller.listApplications(env, req(platform))).data;
    const grants = (await controller.listGrants({ ...env, applicationId: first.id }, req(platform))).data;

    expect([teams.length, applications.length, grants.length]).toEqual([500, 500, 500]);
    expect(teams[0]).toMatchObject({ slug: "team-000", members: ["a@example.test"] });
    expect(teams.some((team) => team.slug === "team-500")).toBe(false);
    // The first application holds every grant; its count is not cut, only the grants list is.
    expect(applications[0]).toMatchObject({ id: first.id, activeGrants: total, capabilities: ["email"] });
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining(`Teams of organization ${ORG} has more than 500 rows`),
      expect.stringContaining(`Applications of ${project.id} (test) has more than 500 rows`),
      expect.stringContaining(`Grants of application ${first.id} has more than 500 rows`),
    ]);
  });
});
