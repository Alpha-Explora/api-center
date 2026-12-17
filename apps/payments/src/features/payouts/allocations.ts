import { z } from 'zod';
import { PayMongoError } from '../../shared/payment-errors';
import type { VerifiedWebhook, WebhookEffects } from '../../shared/payment-owner-store';
import type { PoolClient } from 'pg';
import type { AllocationStatus, Centavos } from './payout-ledger';
import { INSTAPAY_CAP } from './payout-policy';
import type { AllocationRecord, PayoutContext, PayoutStore, RefundFact } from './payout-store';

export const allocationsInput = z.array(z.object({
  payeeId: z.string().regex(/^pye_[A-Za-z0-9]+$/),
  amount: z.number().int().positive().max(INSTAPAY_CAP),
}).strict()).min(1).max(20)
  .refine((items) => new Set(items.map((item) => item.payeeId)).size === items.length, { message: 'Each payee may appear once' });

export type AllocationInput = Array<z.infer<typeof allocationsInput>[number] & {price?:Record<string,unknown>}>;

export type AllocationView = { id: string; payeeId: string; amount: Centavos; status: AllocationStatus; paymentId: string | null };

export type PaidResource = { type: AllocationRecord['resourceType']; id: string; gross: Centavos; referenceId: string; merchantAccountId?: string };

export function parseAllocations(body: unknown): AllocationInput | undefined {
  const raw = (body as { allocations?: unknown } | undefined)?.allocations;
  if (raw === undefined) return undefined;
  const parsed = allocationsInput.safeParse(raw);
  if (!parsed.success) {
    throw new PayMongoError('allocations must list each payee once, each a whole amount from 1 to 5,000,000 centavos', 400, 'INVALID_ALLOCATIONS');
  }
  return parsed.data;
}

export async function validateAllocations(store: PayoutStore, context: PayoutContext, items: AllocationInput, gross: Centavos): Promise<void> {
  const total = items.reduce((sum, item) => sum + item.amount, 0);
  if (!Number.isSafeInteger(gross) || total > gross) {
    throw new PayMongoError('Allocations add up to more than the payment amount', 400, 'ALLOCATIONS_EXCEED_AMOUNT');
  }
  const payees = await store.findPayees(context.environment, context.projectId, items.map((item) => item.payeeId));
  if (payees.length !== items.length) throw new PayMongoError('Payee not found', 404, 'PAYEE_NOT_FOUND');
  if (payees.some((payee) => payee.status !== 'active')) throw new PayMongoError('Payee is suspended', 409, 'PAYEE_SUSPENDED');
}

export async function attachAllocations(deps: { store: PayoutStore },
  context: PayoutContext, resource: PaidResource, items: AllocationInput): Promise<AllocationView[]> {
  const created = await deps.store.insertAllocations(context, items.map((item) => ({
    payeeId: item.payeeId,
    price: item.price,
    merchantAccountId: resource.merchantAccountId ?? 'parent',
    resourceType: resource.type,
    resourceId: resource.id,
    referenceId: resource.referenceId,
    template: resource.type === 'payment_link',
    paymentId: null,
    amount: item.amount,
    grossAmount: resource.gross,
    status: 'awaiting_payment' as const,
  })));
  return created.map(allocationView);
}

export function allocationView(allocation: AllocationRecord): AllocationView {
  return { id: allocation.id, payeeId: allocation.payeeId, amount: allocation.amount, status: allocation.status, paymentId: allocation.paymentId };
}

export type PriorRefunds = (paymentId: string, environment: 'test' | 'live') => Promise<RefundFact[]>;

export function payoutWebhookEffects(store: PayoutStore, priorRefunds: PriorRefunds = async () => []): WebhookEffects {
  return {
    async apply(webhook: VerifiedWebhook, client?: PoolClient) {
      if (webhook.paidResource) {
        const held = await store.holdForPayment(webhook.environment,
          { type: webhook.paidResource.resourceType, id: webhook.paidResource.resourceId }, webhook.paidResource.paymentId, client);
        if (held.length) {
          for (const refund of await priorRefunds(webhook.paidResource.paymentId, webhook.environment)) {
            await store.applyRefund(webhook.environment, refund, client);
          }
        }
      }
      for (const refund of webhook.refunds ?? []) await store.applyRefund(webhook.environment, refund, client);
    },
  };
}
