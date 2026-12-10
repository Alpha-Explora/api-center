import { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";

export function requiredAudit(): jest.Mock {
  const service = new AuditEventsService({ warn() {}, error() {}, log() {} } as never);
  return jest.fn((event: Parameters<AuditEventsService["recordRequired"]>[0], db?: Parameters<AuditEventsService["recordRequired"]>[1]) =>
    service.recordRequired(event, db),
  );
}
