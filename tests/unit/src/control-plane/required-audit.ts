// A recordRequired mock that holds each event to the real AuditEventsService rules (actor, resource,
// environment and correlation evidence) and writes it through the transaction it is given, so a
// test fails when a control-plane change records an event production would refuse.

import { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";

export function requiredAudit(): jest.Mock {
  const service = new AuditEventsService({ warn() {}, error() {}, log() {} } as never);
  return jest.fn((event: Parameters<AuditEventsService["recordRequired"]>[0], db?: Parameters<AuditEventsService["recordRequired"]>[1]) =>
    service.recordRequired(event, db),
  );
}
