export const PAYMENT_METHODS = ['card', 'gcash', 'paymaya', 'qrph'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export function enabledPaymentMethods(environment: 'test' | 'live', env: NodeJS.ProcessEnv = process.env): PaymentMethod[] {
  const configured = env[`APICENTER_PAYMENT_METHODS_${environment.toUpperCase()}`];
  if (configured === undefined) return [...PAYMENT_METHODS];
  const listed = new Set(configured.split(',').map((method) => method.trim()));
  return PAYMENT_METHODS.filter((method) => listed.has(method));
}
