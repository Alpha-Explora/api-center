import { databaseConfigured } from "@config/database-configured";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "@database/prisma.service";
import { ServiceUnavailableError } from "@shared/errors";

export type TenantDb = Prisma.TransactionClient;
export type TenantScope = { organizationId: string } | "platform";

export interface TenantTransactionOptions {
  timeoutMs: number;
  maxWaitMs: number;
}

export const DEFAULT_TENANT_TRANSACTION: TenantTransactionOptions = { timeoutMs: 10_000, maxWaitMs: 8_000 };

export const BULK_TENANT_TRANSACTION: TenantTransactionOptions = { timeoutMs: 120_000, maxWaitMs: 15_000 };

export function requireControlPlaneDatabase(): void {
  if (!databaseConfigured()) {
    throw new ServiceUnavailableError("The control plane requires the APICenter database");
  }
}

export async function withTenant<T>(
  prisma: PrismaService,
  scope: TenantScope,
  work: (db: TenantDb) => Promise<T>,
  options: TenantTransactionOptions = DEFAULT_TENANT_TRANSACTION,
): Promise<T> {
  requireControlPlaneDatabase();
  const organizationId = scope === "platform" ? "" : scope.organizationId;
  const platform = scope === "platform" ? "platform" : "";
  return prisma.$transaction(
    async (db) => {
      await db.$executeRaw`SELECT set_config('apicenter.organization_id', ${organizationId}, true), set_config('apicenter.scope', ${platform}, true)`;
      return work(db);
    },
    { timeout: options.timeoutMs, maxWait: options.maxWaitMs },
  );
}

export async function credentialOrganization(prisma: PrismaService, lookupPrefix: string): Promise<string | undefined> {
  requireControlPlaneDatabase();
  const rows = await prisma.$queryRaw<{ organization_id: string | null }[]>`
    SELECT apic_catalog.cp_credential_organization(${lookupPrefix}) AS organization_id`;
  return rows[0]?.organization_id ?? undefined;
}
