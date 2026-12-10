import { PlatformOperatorsService } from "../../../../apps/gateway/src/domains/control-plane/platform-operators.service";

// Adding or removing a platform operator and its audit event commit together: if the event cannot be
// written, the transaction (and so the change) fails.
describe("platform operator changes and their audit events", () => {
  const config = { platformAdminEmails: ["root@example.test"] };

  function harness(options: { current?: { removedAt: Date | null } | null; auditFails?: boolean } = {}) {
    const db = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      platformOperator: {
        findUnique: jest.fn().mockResolvedValue(options.current ?? null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(2),
      },
    };
    const prisma = { $transaction: jest.fn(async (work: (tx: typeof db) => Promise<unknown>) => work(db)) };
    const audit = {
      record: jest.fn(),
      recordRequired: jest.fn(options.auditFails ? () => Promise.reject(new Error("audit write failed")) : () => Promise.resolve({})),
    };
    const service = new PlatformOperatorsService(prisma as never, config as never, audit as never);
    return { service, db, audit };
  }

  it("writes the added event through the change's own transaction", async () => {
    const { service, db, audit } = harness();
    await service.add("ops@example.test", "root@example.test");
    expect(audit.recordRequired).toHaveBeenCalledWith(
      expect.objectContaining({ type: "platform.operator.added", resourceId: "ops@example.test", environment: "none",
        correlationId: expect.any(String) }),
      db,
    );
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("writes no event when the operator is already active", async () => {
    const { service, audit } = harness({ current: { removedAt: null } });
    await service.add("ops@example.test", "root@example.test");
    expect(audit.recordRequired).not.toHaveBeenCalled();
  });

  it("fails the removal when its audit event cannot be written", async () => {
    const { service, db } = harness({ current: { removedAt: null }, auditFails: true });
    await expect(service.remove("ops@example.test", "root@example.test")).rejects.toThrow("audit write failed");
    expect(db.platformOperator.update).toHaveBeenCalled();
  });
});
