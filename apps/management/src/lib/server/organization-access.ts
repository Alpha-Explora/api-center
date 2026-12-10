import "server-only";
import type { ManagementSession } from "./management-auth";
import { ManagementAccessError } from "./management-errors";
import { authenticateConsoleRequest } from "./require-management-session";

export async function requirePlatformAdministrator(request: Request): Promise<ManagementSession> {
  const { session } = await authenticateConsoleRequest(request);
  if (!session.platformAdmin) throw ManagementAccessError.platformAdminRequired();
  return session;
}
