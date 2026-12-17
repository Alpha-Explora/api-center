import { FeatureRequestService } from "../../../../../apps/gateway/src/domains/control-plane/features/feature-request.service";
import { FeatureRequestsController } from "../../../../../apps/gateway/src/domains/control-plane/features/feature-requests.controller";
import { requiredAudit } from "../required-audit";

const organizationId = "9cb3f8a4-0a56-4c61-a087-6abd02a9e1f0";
const projectId = "prj_aaaaaaaaaaaaaaaaaaaaaaaa";

describe("feature access by environment", () => {
  it("requires independent confirmation before approving a hold exception", async () => {
    const request = { feature: "payouts.sending", change: { holdException: true }, requestedBy: "requester@example.test",
      organizationId, projectId, environmentKind: "live" };
    const requests = { claim: jest.fn().mockResolvedValue({ token: "claim", request }), release: jest.fn(),
      finish: jest.fn().mockResolvedValue(request), record: jest.fn() };
    const appliers = { approvePilot: jest.fn() };
    const controller = new FeatureRequestsController({} as never, requests as never, appliers as never, {} as never);
    const req = { consoleActor: { kind: "member", email: "ops@example.test", platformAdmin: true } } as never;
    const id = "frq_aaaaaaaaaaaaaaaaaaaaaaaa";
    await expect(controller.decide(id, { approve: true }, req)).rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
    expect(requests.release).toHaveBeenCalledWith(id, "claim");
    expect(appliers.approvePilot).not.toHaveBeenCalled();
    await controller.decide(id, { approve: true, destinationVerified: true }, req);
    expect(appliers.approvePilot).toHaveBeenCalledTimes(1);
  });

  it("refuses requests for payout features that are self-service in test, before touching storage", async () => {
    const prisma = { $transaction: jest.fn() };
    const service = new FeatureRequestService(prisma as never, { record: jest.fn(), recordRequired: requiredAudit() } as never);
    for (const feature of ["payouts.sending", "payouts.merchant_account", "payouts.payee_wallets", "sms.sender"] as const) {
      await expect(service.create({ organizationId, projectId, environmentKind: "test" }, { feature, change: {}, reason: "Try it" },
        "dev@example.test")).rejects.toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("lists payout features as usable in test and only sending requestable in live", async () => {
    const controller = new FeatureRequestsController(
      { require: jest.fn().mockResolvedValue({}) } as never,
      { listForEnvironment: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      { call: jest.fn().mockResolvedValue({ data: [] }) } as never,
    );
    const req = { consoleActor: { kind: "member", email: "dev@example.test", subject: "s", platformAdmin: false } } as never;
    const views = async (environment: "test" | "live") => Object.fromEntries(
      (await controller.list({ organizationId, projectId, environment }, req)).data.map((view) => [view.key, view]));

    const test = await views("test");
    const live = await views("live");
    for (const key of ["payouts.sending", "payouts.merchant_account"]) {
      expect(test[key]).toMatchObject({ release: "available", offered: true, requestable: false });
      expect(live[key]).toMatchObject(key === "payouts.sending" ? { release:"pilot", offered:true, requestable:true } : { release: "coming_soon", offered: true, requestable: false });
    }
    expect(test["payouts.payee_wallets"]).toMatchObject({ release: "pilot", requestable: false });
    expect(live["payments.live"]).toMatchObject({ release: "available", requestable: true });
    expect(test["plan.upgrade"]).toMatchObject({ requestable: true });
  });
});

it("restricts project operator cancellation to their own payout request", async () => {
  const access = { require: jest.fn().mockResolvedValue({ organizationRole: "viewer", projectRoles: new Map([[projectId, "operator"]]) }) };
  const requests = { cancel: jest.fn() };
  const controller = new FeatureRequestsController(access as never, requests as never, {} as never, {} as never);
  const email = "operator@example.test";
  const requestId = "frq_aaaaaaaaaaaaaaaaaaaaaaaa";
  await controller.cancel({ organizationId, projectId, environment: "live", requestId },
    { consoleActor: { kind: "member", email, subject: "s", platformAdmin: false } } as never);
  expect(access.require).toHaveBeenCalledWith(expect.anything(), organizationId, "project.finance", expect.anything());
  expect(requests.cancel).toHaveBeenCalledWith(expect.anything(), requestId, email, false, "payouts.sending");
});
