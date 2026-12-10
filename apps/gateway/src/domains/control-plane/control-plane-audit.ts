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
  environment?: string;
  severity?: "info" | "warning";
  payload?: Record<string, unknown>;
}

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
      environment: event.environment || "none",
      correlationId: currentCorrelationId() ?? `cp-${randomUUID()}`,
      severity: event.severity ?? "info",
      message: event.type.replaceAll(".", " "),
      payload: event.payload ?? {},
    },
    db,
  );
}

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
