// Shared pieces of every control-plane change: its audit event, written in the change's own
// transaction, and the mapping of a unique-constraint violation to a 409.

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { AuditEventRecord, AuditEventsService } from "@audit/audit-events.service";
import { ConflictError } from "@shared/errors";
import { currentCorrelationId } from "@shared/request-context";
import type { TenantDb } from "./tenant-transaction";

export interface ControlPlaneAuditEvent {
  type: string;
  actor: string;
  actionFamily: NonNullable<AuditEventRecord["actionFamily"]>;
  organizationId: string;
  projectId?: string;
  resourceType: string;
  resourceId: string;
  /** test or live; an organization-level change has none and is recorded as "none". */
  environment?: string;
  severity?: "info" | "warning";
  payload?: Record<string, unknown>;
}

/**
 * Records a control-plane change through the transaction that makes it. The event is required: if it
 * cannot be written, the transaction (and so the change) rolls back, and a committed change always
 * has its event.
 */
export async function recordControlPlaneAudit(audit: AuditEventsService, db: TenantDb, event: ControlPlaneAuditEvent): Promise<void> {
  await audit.recordRequired(
    {
      type: event.type,
      actionFamily: event.actionFamily,
      actor: event.actor,
      organizationId: event.organizationId,
      ...(event.projectId ? { projectId: event.projectId } : {}),
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      // A required event must name its environment and the request it came from.
      environment: event.environment || "none",
      correlationId: currentCorrelationId() ?? `cp-${randomUUID()}`,
      severity: event.severity ?? "info",
      message: event.type.replaceAll(".", " "),
      payload: event.payload ?? {},
    },
    db,
  );
}

/** Runs `work`, turning a unique-constraint violation (Prisma P2002) into a 409 with `message`. */
export async function uniqueOrConflict<T>(message: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(message);
    throw error;
  }
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
