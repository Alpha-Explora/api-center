import { isMockMode, paymongoRequest } from '../../shared/paymongo-client';
import type { Unchecked } from '../../shared/unchecked';

function invoice(data: Unchecked) {
  const attributes = data?.attributes || {};
  return {
    invoiceId: data.id,
    subscriptionId: attributes.resource_id || attributes.subscription_id,
    status: attributes.status === 'unpaid' ? 'open' : attributes.status || 'draft',
    amount: attributes.amount_due ?? attributes.amount ?? 0,
    currency: attributes.currency || 'PHP',
  };
}

/** Provides invoice reads through the shared payment provider client. */
export class InvoicesService {
  async listForSubscription(subscriptionId: string) {
    if (isMockMode()) return [];
    const resourceId = encodeURIComponent(subscriptionId);
    const response = await paymongoRequest(`/subscriptions/invoices?resource_id=${resourceId}&limit=100`);
    return (Array.isArray(response?.data) ? response.data : []).map(invoice);
  }

  async get(invoiceId: string) {
    if (isMockMode()) return { invoiceId, status: 'draft', amount: 0, currency: 'PHP' };
    const response = await paymongoRequest(`/subscriptions/invoices/${encodeURIComponent(invoiceId)}`);
    return invoice(response?.data);
  }
}
