import crypto from 'node:crypto';
import { PayMongoError } from '../../shared/payment-errors';
import { MemoryPaymentStore, assertTribeCanRead } from '../../shared/payment-store';
import { isMockMode, paymongoRequest, type PayMongoAccount } from '../../shared/paymongo-client';
import { checkoutPaymentStatus, normalizeAmount, paidCheckoutPayment } from './checkout.model';
import type { PaidCheckoutPayment } from './checkout.model';
import type { Unchecked } from '../../shared/unchecked';

/** Speaks the payment provider's checkout IDs only; the runtime maps them to APICenter IDs. */
export class CheckoutService {
  constructor(private readonly store = MemoryPaymentStore.getInstance()) {}

  async charge(chargeData: Unchecked, options: { idempotencyKey?: string; tribeId?: string; account?: PayMongoAccount } = {}) {
    const paymentMethodsAllowed = chargeData.paymentMethodsAllowed || ['card', 'gcash', 'paymaya'];
    const tribeId = options.tribeId || chargeData.tribeId;

    if (isMockMode()) {
      const checkoutId = `cs_mock_${crypto.randomUUID().replace(/-/g, '')}`;
      const session = {
        checkoutId,
        provider: 'paymongo',
        status: 'pending',
        referenceId: chargeData.referenceId,
        redirectUrl: chargeData.successUrl || 'https://checkout.paymongo.local/mock',
        amount: chargeData.amount ? normalizeAmount(chargeData.amount, chargeData.currency) : { value: 10000, currency: 'PHP' },
        paymentMethodsAllowed,
        metadata: chargeData.metadata,
        createdAt: new Date().toISOString(),
      };

      await this.store.saveCheckoutSession({ ...session, tribeId });
      return session;
    }

    const body = {
      data: {
        attributes: {
          line_items: chargeData.lineItems || [{
            name: chargeData.description || chargeData.referenceId || 'Payment',
            amount: chargeData.amount,
            currency: chargeData.currency || 'PHP',
            quantity: 1,
          }],
          payment_method_types: paymentMethodsAllowed,
          success_url: chargeData.successUrl,
          cancel_url: chargeData.cancelUrl,
          description: chargeData.description,
          metadata: chargeData.metadata,
        },
      },
    };

    const response = await paymongoRequest('/checkout_sessions', {
      method: 'POST',
      body,
      idempotencyKey: options.idempotencyKey, account: options.account,
    });

    const providerData = response?.data || {};
    const attributes = providerData.attributes || {};
    const checkoutId: string = providerData.id;
    if (typeof checkoutId !== 'string' || !checkoutId) {
      throw new PayMongoError('The payment provider did not return a checkout ID', 502, 'INVALID_PROVIDER_RESPONSE');
    }

    const session = {
      checkoutId,
      provider: 'paymongo',
      status: checkoutPaymentStatus(attributes),
      referenceId: chargeData.referenceId,
      redirectUrl: attributes.checkout_url || chargeData.successUrl,
      expiresAt: attributes.expires_at ? new Date(attributes.expires_at * 1000).toISOString() : undefined,
      amount: chargeData.amount ? normalizeAmount(chargeData.amount, chargeData.currency) : { value: attributes.amount, currency: 'PHP' },
      paymentMethodsAllowed,
      metadata: chargeData.metadata,
      createdAt: new Date().toISOString(),
    };

    await this.store.saveCheckoutSession({ ...session, tribeId });
    return session;
  }

  async getCheckoutSession(checkoutId: string, options: { includePayment?: boolean; account?: PayMongoAccount } = {}): Promise<{
    checkoutId: string; provider: 'paymongo'; status: 'paid' | 'pending' | 'expired'; redirectUrl?: string;
    createdAt?: string; paymentId?: string; paidPayment?: PaidCheckoutPayment;
  }> {
    if (isMockMode()) {
      return {
        checkoutId,
        provider: 'paymongo',
        status: 'pending',
        redirectUrl: `https://checkout.paymongo.local/${checkoutId}`,
        createdAt: new Date().toISOString(),
      };
    }

    const response = await paymongoRequest(`/checkout_sessions/${encodeURIComponent(checkoutId)}`, { account: options.account });
    const providerData = response?.data || {};
    const attributes = providerData.attributes || {};

    if (providerData.id !== checkoutId) {
      throw new PayMongoError('The payment provider returned a different checkout session', 502, 'PROVIDER_RESOURCE_MISMATCH');
    }
    const payment = paidCheckoutPayment(attributes);
    return {
      checkoutId,
      provider: 'paymongo',
      status: checkoutPaymentStatus(attributes),
      ...(options.includePayment && payment ? { paymentId: payment.paymentId, paidPayment: payment } : {}),
      ...(attributes.checkout_url ? { redirectUrl: attributes.checkout_url } : {}),
    };
  }

  async getCheckoutStatus(checkoutId: string, options: { tribeId?: string } = {}) {
    const stored = await this.store.getCheckoutSessionStatus(checkoutId);
    if (stored) {
      assertTribeCanRead(stored, options.tribeId);
      if (stored.status === 'paid' || isMockMode()) return stored;
    }
    const fresh = await this.getCheckoutSession(checkoutId);
    if (!stored) return fresh;
    const current = await this.store.getCheckoutSessionStatus(checkoutId);
    if (current?.status === 'paid') return current;
    return this.store.updateCheckoutStatus(checkoutId, fresh);
  }

  async getCheckoutStatusByReference(referenceId: string, options: { tribeId?: string } = {}) {
    if (!options.tribeId) {
      throw new PayMongoError('A tribe context is required to look up checkout status by reference.', 400);
    }
    const stored = await this.store.getCheckoutSessionByReference(referenceId, options.tribeId);
    if (stored) return this.getCheckoutStatus(stored.checkoutId, options);
    throw new PayMongoError(`Checkout session for reference '${referenceId}' was not found.`, 404);
  }

  async markCheckoutCancelled(checkoutId: string, options: { tribeId?: string; reason?: string; idempotencyKey?: string; account?: PayMongoAccount } = {}) {
    const current = await this.store.getCheckoutSessionStatus(checkoutId);
    const reason = options.reason || 'user_returned_from_cancel_url';
    if (current) assertTribeCanRead(current, options.tribeId);
    if (!isMockMode()) {
      await paymongoRequest(`/checkout_sessions/${encodeURIComponent(checkoutId)}/expire`, {
        method: 'POST',
        idempotencyKey: options.idempotencyKey, account: options.account,
      });
    }
    const updated = await this.store.updateCheckoutStatus(checkoutId, { status: 'expired', cancellationReason: reason });
    return { ...(updated || current || {}), checkoutId, provider: 'paymongo', status: 'expired', reason };
  }
}
