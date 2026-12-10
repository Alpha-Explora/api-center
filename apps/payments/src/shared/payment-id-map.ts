import { mintId, mintedIdPattern } from '@apicenter/runtime';

export const PUBLIC_ID_PREFIX = {
  checkout: 'chk',
  intent: 'pi',
  payment: 'pay',
  refund: 'ref',
  customer: 'cus',
  plan: 'plan',
  payment_link: 'pl',
  subscription: 'sub',
  invoice: 'inv',
} as const;

export type PaymentResourceType = keyof typeof PUBLIC_ID_PREFIX;

export const PAYMENT_PROVIDER = 'paymongo';

export function mintPublicId(type: PaymentResourceType): string {
  return mintId(PUBLIC_ID_PREFIX[type]);
}

export const PUBLIC_ID_PATTERN = mintedIdPattern(Object.values(PUBLIC_ID_PREFIX));
