import { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";
import { recordControlPlaneAudit } from "../../../../apps/gateway/src/domains/control-plane/control-plane-audit";
import { runWithCorrelationId } from "../../../../apps/gateway/src/shared/request-context";

const event = {
  type: "control_plane.project.renamed",
  actionFamily: "lifecycle",
  severity: "info",
  actor: "owner@example.test",
  message: "control_plane project renamed",
  organizationId: "6f1c1d1e-0000-4000-8000-0000000000a1",
  resourceType: "cp_project",
  resourceId: "prj_aaaaaaaaaaaaaaaaaaaaaaaa",
  environment: "none",
  correlationId: "corr-1",
} as const;

describe("AuditEventsService.recordRequired", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };

  beforeAll(() => {
    process.env.DATABASE_URL = "postgresql://fixture:fixture@127.0.0.1:1/apicenter_test";
  });

  afterAll(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it("writes through the transaction it is given, not the service's own client", async () => {
    const own = { auditEvent: { create: jest.fn() } };
    const transaction = { auditEvent: { create: jest.fn().mockResolvedValue({}) } };
    const audit = new AuditEventsService(logger as never, own as never);

    await audit.recordRequired(event, transaction as never);

    expect(transaction.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: "control_plane.project.renamed", actorId: "owner@example.test" }) }),
    );
    expect(own.auditEvent.create).not.toHaveBeenCalled();
  });

  it("refuses an event without the evidence a required event needs", async () => {
    const transaction = { auditEvent: { create: jest.fn() } };
    const audit = new AuditEventsService(logger as never);
    const { correlationId: _correlationId, ...withoutCorrelation } = event;
    await expect(audit.recordRequired(withoutCorrelation, transaction as never)).rejects.toThrow("correlation id");
    expect(transaction.auditEvent.create).not.toHaveBeenCalled();
  });

  it("throws when the write fails, and does not list the event as recorded", async () => {
    const transaction = { auditEvent: { create: jest.fn().mockRejectedValue(new Error("connection reset")) } };
    const own = { auditEvent: { findMany: jest.fn().mockRejectedValue(new Error("read failed")) } };
    const audit = new AuditEventsService(logger as never, own as never);

    await expect(audit.recordRequired(event, transaction as never)).rejects.toThrow("connection reset");
    // The read falls back to the in-memory cache, which must not hold the lost event.
    expect(await audit.list()).toEqual([]);
  });
});

describe("control-plane audit events", () => {
  it("carry the request's correlation ID, and an environment even for an organization-level change", async () => {
    const recordRequired = jest.fn().mockResolvedValue(undefined);
    const db = {} as never;
    const change = {
      type: "control_plane.organization.renamed",
      actor: "owner@example.test",
      actionFamily: "lifecycle" as const,
      organizationId: "6f1c1d1e-0000-4000-8000-0000000000a1",
      resourceType: "organization",
      resourceId: "6f1c1d1e-0000-4000-8000-0000000000a1",
    };

    await runWithCorrelationId("req-123", () => recordControlPlaneAudit({ recordRequired } as never, db, change));
    await recordControlPlaneAudit({ recordRequired } as never, db, change);

    expect(recordRequired.mock.calls[0]).toEqual([expect.objectContaining({ correlationId: "req-123", environment: "none" }), db]);
    // Outside a request (a script), the event still gets its own correlation ID.
    expect(recordRequired.mock.calls[1][0].correlationId).toMatch(/^cp-/);
  });
});

describe("AuditEventsService.record (best effort)", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  beforeAll(() => { process.env.DATABASE_URL = "postgresql://fixture:fixture@127.0.0.1:1/apicenter_test"; });
  afterAll(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it("does not fail the caller, but logs the whole unwritten event at error level", async () => {
    const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    const own = { auditEvent: { create: jest.fn().mockRejectedValue(new Error("connection reset")) } };
    const audit = new AuditEventsService(logger as never, own as never);

    await expect(audit.record(event)).resolves.toMatchObject({ type: event.type });

    expect(logger.error).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(logger.error.mock.calls[0][0]);
    expect(logged).toMatchObject({
      type: "apicenter_audit_event_unwritten",
      error: "connection reset",
      event: { type: event.type, actor: event.actor, resourceType: event.resourceType, resourceId: event.resourceId },
    });
  });
});
