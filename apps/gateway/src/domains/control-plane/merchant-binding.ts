import { AppError } from "@shared/errors";

export function merchantOrganizationIds(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PAYMENTS_MERCHANT_ORGANIZATION_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
}

export function merchantBindingStatus(organizationId: string, env: NodeJS.ProcessEnv = process.env) {
  const bound = merchantOrganizationIds(env).includes(organizationId.toLowerCase());
  return {
    organizationId,
    bound,
    reason: bound ? null : "This organization has no approved payments merchant binding, so payments cannot be enabled.",
  };
}

export function assertMerchantBinding(organizationId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!merchantOrganizationIds(env).includes(organizationId.toLowerCase())) {
    throw new AppError(
      "Payments need an approved merchant binding for this organization; none is configured",
      403,
      "PAYMENTS_MERCHANT_NOT_BOUND",
    );
  }
}
