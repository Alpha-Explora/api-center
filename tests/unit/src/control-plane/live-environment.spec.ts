import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { PrismaService } from "../../../../apps/gateway/src/database/prisma.service";
import type { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";
import type { ApprovalRequestService } from "../../../../apps/gateway/src/domains/governance/approvals/approval-request.service";
import { ControlPlaneAdminService } from "../../../../apps/gateway/src/domains/control-plane/control-plane-admin.service";
import { ApplicationAccessService } from "../../../../apps/gateway/src/domains/control-plane/application-access.service";
import { RuntimeContextSigner } from "../../../../apps/gateway/src/domains/control-plane/runtime-context.signer";
import { QuotaService } from "../../../../apps/gateway/src/domains/control-plane/quota.service";
import { LiveEnvironmentService } from "../../../../apps/gateway/src/domains/control-plane/live-environment.service";
import { CapabilityConfigurationService } from "../../../../apps/gateway/src/domains/control-plane/capability-configuration.service";
import { createFakeControlPlanePrisma, type FakeControlPlanePrisma } from "./fake-control-plane-prisma";
import { requiredAudit } from "./required-audit";

const ORG = "6f1c1d1e-0000-4000-8000-0000000000e1";
const actor = "admin@example.test";

let prisma: FakeControlPlanePrisma;
let admin: ControlPlaneAdminService;
let quotas: QuotaService;
let live: LiveEnvironmentService;
let access: ApplicationAccessService;
let approvals: { assertApprovedForAction: jest.Mock };
const { privateKey } = generateKeyPairSync("ed25519");

beforeEach(() => {
  process.env.DATABASE_URL = "postgresql://fixture:fixture@127.0.0.1:1/apicenter_test";
  prisma = createFakeControlPlanePrisma();
  prisma.organization.rows.push({ id: ORG, status: "active" });
  const db = prisma as unknown as PrismaService;
  const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() } as unknown as AuditEventsService;
  approvals = { assertApprovedForAction: jest.fn().mockResolvedValue({ status: "applied" }) };
  admin = new ControlPlaneAdminService(db, audit);
  quotas = new QuotaService(db, audit);
  live = new LiveEnvironmentService(db, approvals as unknown as ApprovalRequestService, audit);
  access = new ApplicationAccessService(
    db,
    new RuntimeContextSigner({ APICENTER_RUNTIME_CONTEXT_SIGNING_KEY: JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "k" }) }),
    quotas,
  );
});

async function projectWithLive() {
  const project = await admin.createProject(ORG, { slug: "serbizio", name: "Serbizio" }, actor);
  const environment = await live.provision(ORG, project.id, actor);
  return { project, environment, scope: { organizationId: ORG, projectId: project.id, environmentKind: "live" as const } };
}

describe("live environments", () => {
  it("starts in provisioning and lists what is missing", async () => {
    const { project, environment } = await projectWithLive();
    expect(environment.status).toBe("provisioning");
    const readiness = await live.readiness(ORG, project.id);
    expect(readiness.ready).toBe(false);
    expect(readiness.checks.filter((check) => !check.passed).map((check) => check.key)).toEqual(["plan", "capability", "application", "grant"]);
  });

  it("refuses a second live environment", async () => {
    const { project } = await projectWithLive();
    await expect(live.provision(ORG, project.id, actor)).rejects.toMatchObject({ status: 409 });
  });

  it("prepares live identities but issues no live credential before activation", async () => {
    const { scope } = await projectWithLive();
    const app = await admin.createApplication(scope, { slug: "api", name: "API (live)" }, actor);
    await expect(admin.issueCredential(scope, app.id, { operationId: randomUUID() }, actor)).rejects.toMatchObject({
      code: "LIVE_ENVIRONMENT_NOT_ACTIVE",
    });
  });

  it("activates only when ready, consuming the project's approval, and then serves live requests", async () => {
    const { project, scope } = await projectWithLive();
    await expect(live.activate(ORG, project.id, "apr_1", actor)).rejects.toMatchObject({ code: "LIVE_NOT_READY" });
    expect(approvals.assertApprovedForAction).not.toHaveBeenCalled();

    await quotas.assignPlan(scope, "standard", actor);
    await admin.setCapability(scope, "email", true, actor);
    const app = await admin.createApplication(scope, { slug: "api", name: "API (live)" }, actor);
    await admin.grant(scope, app.id, { capability: "email", action: "email:send" }, actor);
    const readiness = await live.readiness(ORG, project.id);
    expect(readiness.ready).toBe(true);
    // Each check reads as a sentence: plan by name, counts with the right plural.
    expect(readiness.checks.map((check) => check.detail)).toEqual([
      "Standard plan",
      "1 capability enabled in live",
      "1 live application, separate from test",
      "1 action granted in live",
    ]);

    const activated = await live.activate(ORG, project.id, "apr_1", actor);
    expect(activated).toMatchObject({ status: "active", activationApprovalId: "apr_1", activatedBy: actor });
    expect(approvals.assertApprovedForAction).toHaveBeenCalledWith(
      { approvalRequestId: "apr_1", actionType: "environment.activate_live", targetEnvironment: "live", targetId: project.id, requireTarget: true },
      expect.anything(),
    );

    const { secret } = await admin.issueCredential(scope, app.id, { operationId: randomUUID() }, actor);
    expect(secret).toMatch(/^ak_live_/);
    const call = await access.authorize({ bearer: secret, capability: "email", method: "POST", relativePath: "/send", requestId: randomUUID() });
    expect(call.identity.environmentKind).toBe("live");
  });

  it("does not activate when the approval is rejected", async () => {
    const { project, scope } = await projectWithLive();
    await quotas.assignPlan(scope, "standard", actor);
    await admin.setCapability(scope, "email", true, actor);
    const app = await admin.createApplication(scope, { slug: "api", name: "API" }, actor);
    await admin.grant(scope, app.id, { capability: "email", action: "email:send" }, actor);
    approvals.assertApprovedForAction.mockRejectedValue(Object.assign(new Error("Approval request target does not match"), { status: 403 }));
    await expect(live.activate(ORG, project.id, "apr_other", actor)).rejects.toThrow("target does not match");
    expect((await live.readiness(ORG, project.id)).status).toBe("provisioning");
  });

  it("suspends and resumes an activated environment, blocking requests while suspended", async () => {
    const { project, scope } = await projectWithLive();
    await expect(live.setStatus(ORG, project.id, "live", "suspended", actor)).rejects.toMatchObject({ code: "LIVE_NOT_ACTIVATED" });
    const testScope = { ...scope, environmentKind: "test" as const };
    await admin.setCapability(testScope, "email", true, actor);
    const app = await admin.createApplication(testScope, { slug: "api", name: "API" }, actor);
    await admin.grant(testScope, app.id, { capability: "email", action: "email:send" }, actor);
    const { secret } = await admin.issueCredential(testScope, app.id, { operationId: randomUUID() }, actor);
    const send = () => access.authorize({ bearer: secret, capability: "email", method: "POST", relativePath: "/send", requestId: randomUUID() });
    await live.setStatus(ORG, project.id, "test", "suspended", actor);
    await expect(send()).rejects.toMatchObject({ code: "ENVIRONMENT_INACTIVE" });
    await live.setStatus(ORG, project.id, "test", "active", actor);
    await expect(send()).resolves.toBeDefined();
  });

  it("records suspend and resume against the environment they changed", async () => {
    const recordRequired = jest.fn().mockResolvedValue(undefined);
    const audited = new LiveEnvironmentService(prisma as unknown as PrismaService, approvals as unknown as ApprovalRequestService, {
      recordRequired,
    } as unknown as AuditEventsService);
    const project = await admin.createProject(ORG, { slug: "audited", name: "Audited" }, actor);
    await audited.provision(ORG, project.id, actor);
    await audited.setStatus(ORG, project.id, "test", "suspended", actor);
    await audited.setStatus(ORG, project.id, "test", "active", actor);

    expect(recordRequired.mock.calls.map(([event]) => [event.type, event.environment])).toEqual([
      ["control_plane.live.provisioned", "live"],
      ["control_plane.environment.suspended", "test"],
      ["control_plane.environment.active", "test"],
    ]);
  });
});

describe("live activation requests", () => {
  /** The real approval service over an in-memory approval_requests table. */
  function realApprovals() {
    const rows: Array<Record<string, unknown>> = [];
    const delegate = {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `apr_${rows.length + 1}`, createdAt: new Date(Date.now() + rows.length), ...data };
        rows.push(row);
        return row;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        rows
          .filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
          .sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime()),
      findUnique: async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null,
      updateMany: async ({ where, data }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
        const row = rows.find((candidate) => candidate.id === where.id && candidate.status === where.status);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
    };
    // The approval_requests table lives in the same database, so a tenant transaction reaches it too.
    Object.assign(prisma, { approvalRequest: delegate });
    const { ApprovalRequestService: Service } = jest.requireActual(
      "../../../../apps/gateway/src/domains/governance/approvals/approval-request.service",
    ) as typeof import("../../../../apps/gateway/src/domains/governance/approvals/approval-request.service");
    return new Service({ approvalRequest: delegate } as unknown as PrismaService);
  }

  async function readyLive(service: LiveEnvironmentService) {
    const project = await admin.createProject(ORG, { slug: "serbizio", name: "Serbizio" }, actor);
    await service.provision(ORG, project.id, actor);
    const scope = { organizationId: ORG, projectId: project.id, environmentKind: "live" as const };
    await quotas.assignPlan(scope, "standard", actor);
    await admin.setCapability(scope, "email", true, actor);
    const app = await admin.createApplication(scope, { slug: "api", name: "API" }, actor);
    await admin.grant(scope, app.id, { capability: "email", action: "email:send" }, actor);
    return project;
  }

  it("needs a second person to approve an activation request", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() } as unknown as AuditEventsService;
    const service = new LiveEnvironmentService(prisma as unknown as PrismaService, realApprovals(), audit);
    const project = await readyLive(service);

    const request = await service.requestActivation(ORG, project.id, "platform-admin", "Serbizio launch");
    const id = String(request.id);
    expect(request).toMatchObject({ actionType: "environment.activate_live", targetId: project.id, status: "pending" });
    await expect(service.listActivationRequests(ORG, project.id)).resolves.toEqual([expect.objectContaining({ id })]);

    await expect(service.decideActivation(ORG, project.id, id, { approve: true, by: "platform-admin" }))
      .rejects.toThrow("Requesters cannot approve their own approval request");

    const approved = await service.decideActivation(ORG, project.id, id, { approve: true, by: "abtorres.it@alphaexplora.com" });
    expect(approved).toMatchObject({ status: "approved", approvedBy: "abtorres.it@alphaexplora.com" });
  });

  it("only decides requests for its own project, and records a rejection reason", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() } as unknown as AuditEventsService;
    const service = new LiveEnvironmentService(prisma as unknown as PrismaService, realApprovals(), audit);
    const project = await readyLive(service);
    const other = await admin.createProject(ORG, { slug: "other", name: "Other" }, actor);
    await service.provision(ORG, other.id, actor);
    const id = String((await service.requestActivation(ORG, project.id, "dev@example.test", "launch")).id);

    await expect(service.decideActivation(ORG, other.id, id, { approve: true, by: "owner@example.test" })).rejects.toMatchObject({ status: 404 });
    await expect(
      service.decideActivation(ORG, project.id, id, { approve: false, by: "owner@example.test", reason: "webhooks not verified" }),
    ).resolves.toMatchObject({ status: "rejected", rejectedBy: "owner@example.test", rejectionReason: "webhooks not verified" });
  });

  it("takes an activation request only from a ready environment with no request open", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() } as unknown as AuditEventsService;
    const service = new LiveEnvironmentService(prisma as unknown as PrismaService, realApprovals(), audit);
    const unready = await admin.createProject(ORG, { slug: "unready", name: "Unready" }, actor);
    await service.provision(ORG, unready.id, actor);
    await expect(service.requestActivation(ORG, unready.id, "dev@example.test", "launch")).rejects.toMatchObject({ code: "LIVE_NOT_READY" });

    const project = await readyLive(service);
    const first = String((await service.requestActivation(ORG, project.id, "dev@example.test", "launch")).id);
    await expect(service.requestActivation(ORG, project.id, "dev@example.test", "again")).rejects.toMatchObject({ code: "ACTIVATION_ALREADY_REQUESTED" });

    await service.decideActivation(ORG, project.id, first, { approve: false, by: "owner@example.test", reason: "not yet" });
    await expect(service.requestActivation(ORG, project.id, "dev@example.test", "fixed")).resolves.toMatchObject({ status: "pending" });
  });
});

describe("environment suspension by APICenter operators", () => {
  async function activeTest() {
    const project = await admin.createProject(ORG, { slug: "ops", name: "Ops" }, actor);
    const scope = { organizationId: ORG, projectId: project.id, environmentKind: "test" as const };
    const app = await admin.createApplication(scope, { slug: "api", name: "API" }, actor);
    return { project, scope, app };
  }

  it("keeps an operator's suspension until an operator resumes it", async () => {
    const { project } = await activeTest();
    await live.setStatus(ORG, project.id, "test", "suspended", "platform", { platform: true });
    await expect(live.setStatus(ORG, project.id, "test", "active", "admin@example.test")).rejects.toMatchObject({ status: 403, code: "SUSPENDED_BY_PLATFORM" });
    await expect(live.setStatus(ORG, project.id, "test", "active", "platform", { platform: true })).resolves.toMatchObject({
      status: "active",
      suspendedByPlatform: false,
    });

    // A project's own suspension stays the project's to undo.
    await live.setStatus(ORG, project.id, "test", "suspended", "admin@example.test");
    await expect(live.setStatus(ORG, project.id, "test", "active", "admin@example.test")).resolves.toMatchObject({ status: "active" });
  });

  it("issues no keys in a suspended test environment", async () => {
    const { project, scope, app } = await activeTest();
    await live.setStatus(ORG, project.id, "test", "suspended", "admin@example.test");
    await expect(admin.issueCredential(scope, app.id, { operationId: randomUUID() }, actor)).rejects.toMatchObject({ code: "ENVIRONMENT_SUSPENDED" });
  });
});

describe("capability configuration", () => {
  it("forwards the email sender for a control-plane project with the admin token, auditing only safe fields", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() };
    const service = new CapabilityConfigurationService(prisma as unknown as PrismaService, audit as unknown as AuditEventsService);
    const fetchImpl = jest.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    service.useFetch(fetchImpl);
    process.env.EMAIL_ADMIN_TOKEN = "email-admin-token";
    process.env.SHARED_SERVICE_ROUTE_EMAIL_TEST = "http://email.internal:4012/";
    const project = await admin.createProject(ORG, { slug: "cfg", name: "Cfg" }, actor);
    const scope = { organizationId: ORG, projectId: project.id, environmentKind: "test" as const };

    await service.configure(scope, "email", "PUT", { fromAddress: "hello@serbizio.example", dailyLimit: 200, apiKey: "should-not-be-audited" }, actor);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`http://email.internal:4012/admin/projects/${project.id}/email-sender/test`);
    expect(init.headers["X-APICenter-Email-Admin-Token"]).toBe("email-admin-token");
    expect(audit.record.mock.calls[0][0].payload).toEqual({ fromAddress: "hello@serbizio.example", dailyLimit: 200 });
    await expect(service.configure(scope, "geo", "PUT", {}, actor)).rejects.toMatchObject({ status: 404 });
    await expect(service.configure(scope, "email", "DELETE", undefined, actor)).rejects.toMatchObject({ status: 404 });
    await expect(
      service.configure({ ...scope, projectId: "prj_zzzzzzzzzzzzzzzzzzzzzzzz" }, "email", "PUT", {}, actor),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reads the email sender without auditing and proxies SMS and OTP settings with their own tokens", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined), recordRequired: requiredAudit() };
    const service = new CapabilityConfigurationService(prisma as unknown as PrismaService, audit as unknown as AuditEventsService);
    const fetchImpl = jest.fn().mockImplementation(async () => new Response(JSON.stringify({ configured: true }), { status: 200 }));
    service.useFetch(fetchImpl);
    process.env.EMAIL_ADMIN_TOKEN = "email-admin-token";
    process.env.SMS_ADMIN_TOKEN = "sms-admin-token";
    process.env.OTP_ADMIN_TOKEN = "otp-admin-token";
    process.env.SHARED_SERVICE_ROUTE_EMAIL_TEST = "http://email.internal:4012";
    process.env.SHARED_SERVICE_ROUTE_SMS_TEST = "http://sms.internal:4011";
    process.env.SHARED_SERVICE_ROUTE_OTP_TEST = "http://otp.internal:4014";
    const project = await admin.createProject(ORG, { slug: "cfg2", name: "Cfg 2" }, actor);
    const scope = { organizationId: ORG, projectId: project.id, environmentKind: "test" as const };

    await expect(service.configure(scope, "email", "GET", undefined, actor)).resolves.toEqual({ configured: true });
    await service.configure(scope, "sms", "PUT", { senderId: "Serbizio" }, actor);
    await service.configure(scope, "otp", "DELETE", undefined, actor);

    const calls = fetchImpl.mock.calls.map(([url, init]) => ({ url, method: init.method, headers: init.headers }));
    expect(calls[0]).toMatchObject({ url: `http://email.internal:4012/admin/projects/${project.id}/email-sender/test`, method: "GET" });
    expect(calls[1]).toMatchObject({ url: `http://sms.internal:4011/admin/projects/${project.id}/sms-sender/test`, method: "PUT" });
    expect(calls[1].headers["X-APICenter-Sms-Admin-Token"]).toBe("sms-admin-token");
    expect(calls[2]).toMatchObject({ url: `http://otp.internal:4014/admin/projects/${project.id}/otp-settings/test`, method: "DELETE" });
    expect(calls[2].headers["X-APICenter-Otp-Admin-Token"]).toBe("otp-admin-token");
    expect(audit.record.mock.calls.map(([event]) => [event.type, event.resourceType, event.payload])).toEqual([
      ["control_plane.capability_config.put", "cp_sms_config", { senderId: "Serbizio" }],
      ["control_plane.capability_config.delete", "cp_otp_config", {}],
    ]);
  });
});
