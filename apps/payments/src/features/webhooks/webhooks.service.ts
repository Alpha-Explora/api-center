import crypto from 'node:crypto';
import { PayMongoError } from '../../shared/payment-errors';
import { OwnerRecord, PaymentOwnerStore, VerifiedWebhook } from '../../shared/payment-owner-store';
import { declineMessage, declineReason } from '../../shared/provider-errors';
import { isRefundStatus, RefundsService } from '../refunds/refunds.service';
import { isMockMode, type PayMongoAccount } from '../../shared/paymongo-client';
import { parseAccountEvent } from '../linked-accounts/account-events';
import type { LinkedAccountOnboarding } from '../linked-accounts/linked-account-onboarding';
import type { Unchecked } from '../../shared/unchecked';

const isPaidPayment = (payment: Unchecked): boolean => payment?.type === 'payment'
  && typeof payment.id === 'string' && payment.id.startsWith('pay_') && payment.attributes?.status === 'paid';

/** PayMongo's reference number for the link a payment was made through. */
function linkReference(payment: Unchecked): string | undefined {
  const attributes = payment?.attributes || {};
  for (const value of [attributes.external_reference_number, attributes.metadata?.pm_reference_number]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/** The last paid payment listed on a PayMongo link object. Entries may be payments or { data: payment }. */
function linkObjectPaymentId(link: Unchecked): string | undefined {
  const fields = link?.attributes || link || {};
  const ids = (Array.isArray(fields.payments) ? fields.payments : [])
    .map((entry: Unchecked) => entry?.data ?? entry)
    .filter((payment: Unchecked) => typeof payment?.id === 'string' && payment.id.startsWith('pay_')
      && (payment.attributes?.status ?? payment.status ?? 'paid') === 'paid')
    .map((payment: Unchecked) => payment.id as string);
  return ids[ids.length - 1];
}

/**
 * How far a webhook's signed timestamp may be from now, in seconds. PayMongo retries for hours and
 * the dashboard resends events for two weeks, and its docs do not say whether a retry is re-signed,
 * so the window covers that span. Replays inside it are stopped by the permanent event-id receipts.
 */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 15 * 24 * 60 * 60;

function webhookToleranceSeconds(): number {
  const configured = Number(process.env.PAYMONGO_WEBHOOK_TOLERANCE_SECONDS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
}

/** A refund object from a webhook: a refund resource, or an entry of a payment's `refunds` list. */
function refundObjects(resourceData: Unchecked, isRefundResource: boolean): Unchecked[] {
  if (isRefundResource) return [resourceData];
  const listed = resourceData?.attributes?.refunds;
  return (Array.isArray(listed) ? listed : []).map((entry: Unchecked) => entry?.data ?? entry)
    .filter((refund: Unchecked) => typeof refund?.id === 'string' && refund.id.startsWith('ref_'));
}

export class WebhooksService {
  constructor(private readonly owners = PaymentOwnerStore.getInstance(), private readonly refunds = new RefundsService(),
    private readonly refundAccount?: (owner: OwnerRecord) => Promise<PayMongoAccount>,
    private readonly onboarding?: Pick<LinkedAccountOnboarding, 'applyProviderEvent'>,
    private readonly childSecret?: (accountId: string) => string | undefined,
    private readonly now: () => number = Date.now) {}
  async processWebhook(payload: Unchecked, options: { signatureHeader?: string; rawBody?: Buffer; environment?: string; accountId?: string } = {}) {
    const environment = options.environment;
    const accountId = options.accountId ?? 'parent';
    const secret = options.accountId ? this.childSecret?.(accountId)
      : environment === 'live' ? process.env.PAYMONGO_LIVE_WEBHOOK_SECRET : process.env.PAYMONGO_TEST_WEBHOOK_SECRET;
    if (options.accountId && !secret) throw new PayMongoError('Invalid PayMongo webhook signature', 401, 'INVALID_SIGNATURE');
    if (!secret) throw new PayMongoError('PayMongo webhook secret is not configured', 503, 'WEBHOOK_NOT_CONFIGURED');
    if (!options.rawBody || !options.signatureHeader || (environment !== 'live' && environment !== 'test')) {
      throw new PayMongoError('Invalid PayMongo webhook signature', 401, 'INVALID_SIGNATURE');
    }
    const parts = new Map(options.signatureHeader.split(',').map((part) => {
      const [key, ...value] = part.trim().split('=');
      return [key, value.join('=')];
    }));
    const timestamp = parts.get('t');
    const signature = parts.get(environment === 'live' ? 'li' : 'te');
    const expected = timestamp && crypto.createHmac('sha256', secret)
      .update(`${timestamp}.${options.rawBody.toString('utf8')}`).digest('hex');
    if (!signature || !expected || !/^[a-f0-9]{64}$/i.test(signature)
      || !crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) {
      throw new PayMongoError('Invalid PayMongo webhook signature', 401, 'INVALID_SIGNATURE');
    }
    // The signed timestamp bounds how long a captured delivery stays usable.
    const signedAt = /^\d{1,12}$/.test(timestamp!) ? Number(timestamp) : Number.NaN;
    if (!Number.isFinite(signedAt) || Math.abs(this.now() / 1000 - signedAt) > webhookToleranceSeconds()) {
      throw new PayMongoError('PayMongo webhook timestamp is outside the accepted window', 401, 'INVALID_SIGNATURE');
    }
    const providerEventId = payload?.data?.id;
    if (typeof providerEventId !== 'string' || !providerEventId.trim()) {
      throw new PayMongoError('PayMongo webhook event ID is required', 400, 'INVALID_WEBHOOK_EVENT');
    }
    const eventType = payload?.data?.attributes?.type;
    const resourceData = payload?.data?.attributes?.data || {};
    const accountEvent = options.accountId ? null : parseAccountEvent(payload);
    // PayMongo's sandbox identity events report livemode=true even on a test-signed delivery.
    const testIdentityEvent = environment === 'test' && accountEvent?.sessionId && payload?.data?.attributes?.livemode === true;
    if (!testIdentityEvent && payload?.data?.attributes?.livemode !== (environment === 'live')) {
      throw new PayMongoError('Webhook environment does not match payment', 403, 'ENVIRONMENT_MISMATCH');
    }
    if (accountEvent && this.onboarding) {
      const result = await this.onboarding.applyProviderEvent(environment, accountEvent);
      return { event: result === 'unknown_account' ? 'ignored' : result,
        data: { eventType, updated: result === 'applied' ? 1 : 0, queued: result === 'applied' } };
    }
    if (eventType === 'payment.refund.updated' || eventType === 'payment.refunded') {
      return this.processRefundWebhook({ providerEventId, eventType, resourceData, environment, rawBody: options.rawBody, accountId });
    }
    let source: OwnerRecord | undefined;
    let payments: Unchecked[] = [];
    let linkEvent = false;
    let linkPaymentId: string | undefined;
    const isLinkObject = typeof resourceData.id === 'string' && resourceData.id.startsWith('link_');
    if (eventType === 'checkout_session.payment.paid' && resourceData.id?.startsWith('cs_')) {
      source = await this.owners.findByProviderId('checkout', resourceData.id, environment);
      payments = Array.isArray(resourceData.attributes?.payments) ? resourceData.attributes.payments : [];
    } else if ((eventType === 'payment.paid' && resourceData.attributes?.origin === 'links')
      || (eventType === 'link.payment.paid' && !isLinkObject)) {
      // A link payment's payment_intent_id belongs to PayMongo, so it is matched on the link's PayMongo
      // reference number. Only the number saved when the link was created can match.
      linkEvent = true;
      const reference = linkReference(resourceData);
      if (isPaidPayment(resourceData) && reference) {
        source = await this.owners.findWebhookSourceByProviderReference('payment_link', reference, environment, accountId);
        linkPaymentId = resourceData.id;
      }
    } else if (eventType === 'link.payment.paid') {
      linkEvent = true;
      source = await this.owners.findByProviderId('payment_link', resourceData.id, environment);
      linkPaymentId = linkObjectPaymentId(resourceData);
    } else if ((eventType === 'payment.paid' || eventType === 'payment.failed') && resourceData.id?.startsWith('pay_')) {
      const intentId = resourceData.attributes?.payment_intent_id;
      if (typeof intentId === 'string' && intentId.startsWith('pi_')) {
        source = await this.owners.findByProviderId('intent', intentId, environment);
        payments = [resourceData];
      }
    }
    if (!source || (source.merchantAccountId ?? 'parent') !== accountId) {
      return { event: 'ignored', data: { eventType, updated: false } };
    }
    if (eventType === 'payment.failed') {
      return this.processIntentFailure({ providerEventId, environment, source, payment: resourceData, payload,
        rawBody: options.rawBody });
    }

    if (linkEvent) {
      const linkPayments = isLinkObject && Array.isArray(resourceData.attributes?.payments)
        ? resourceData.attributes.payments.map((entry: Unchecked) => entry?.data ?? entry).filter(isPaidPayment)
        : isPaidPayment(resourceData) ? [resourceData] : [];
      const publicPaymentIds = await this.publicPaymentIds(environment,
        [...linkPayments.map((payment: Unchecked) => payment.id as string), ...(linkPaymentId ? [linkPaymentId] : [])]);
      const paidPaymentId = linkPaymentId ? publicPaymentIds.get(linkPaymentId) : undefined;
      const linkSource = source;
      const applied = await this.owners.applyVerifiedWebhook({ providerEventId, environment, eventType,
        payloadHash: crypto.createHash('sha256').update(options.rawBody).digest('hex'),
        receiptStatus: 'processed', updates: [{ ...source, status: 'paid',
          snapshot: { status: 'paid', paidAt: new Date().toISOString(),
            ...(paidPaymentId ? { paymentId: paidPaymentId } : {}) } },
          ...linkPayments.map((payment: Unchecked) => this.paymentRecord(linkSource, payment, publicPaymentIds.get(payment.id)!))],
        ...(paidPaymentId ? { paidResource: { resourceType: 'payment_link', resourceId: source.resourceId, paymentId: paidPaymentId } } : {}) });
      return { event: applied.duplicate ? 'duplicate' : 'processed', data: { eventType, updated: applied.duplicate ? 0 : 1 } };
    }

    const paid = payments.filter(isPaidPayment);
    if (paid.length === 0) return { event: 'processed', data: { eventType, updated: 0 } };
    const publicPaymentIds = await this.publicPaymentIds(environment, paid.map((payment) => payment.id as string));
    const firstPaymentId = publicPaymentIds.get(paid[0].id)!;
    const paidSource = source;
    const updates: OwnerRecord[] = paid.map((payment) => this.paymentRecord(paidSource, payment, publicPaymentIds.get(payment.id)!));
    updates.push({ ...source, status: eventType === 'payment.paid' ? 'succeeded' : 'paid', snapshot: { ...source.snapshot,
      status: eventType === 'payment.paid' ? 'succeeded' : 'paid', paymentId: firstPaymentId } });

    const queued = eventType === 'checkout_session.payment.paid'
      ? this.checkoutPaidEvent(source, paid[0], firstPaymentId, payload)
      : this.intentEvent('payment.intent.paid', source, paid[0], firstPaymentId, payload);
    const applied = await this.owners.applyVerifiedWebhook({
      providerEventId,
      environment,
      eventType,
      payloadHash: crypto.createHash('sha256').update(options.rawBody).digest('hex'),
      updates,
      ...queued,
      ...(source.resourceType === 'intent' || source.resourceType === 'checkout'
        ? { paidResource: { resourceType: source.resourceType, resourceId: source.resourceId, paymentId: firstPaymentId } } : {}),
    });
    if (queued.receiptStatus === 'needs_reconciliation' && !applied.duplicate) {
      console.warn(JSON.stringify({ type: 'apicenter_payment_webhook_needs_reconciliation',
        providerEventId, environment, reason: queued.receiptNote }));
    }
    return { event: applied.duplicate ? 'duplicate' : 'processed',
      data: { eventType, updated: applied.duplicate ? 0 : paid.length, queued: applied.queued } };
  }

  private async processRefundWebhook(input: { providerEventId: string; eventType: string; resourceData: Unchecked;
    environment: 'test' | 'live'; rawBody: Buffer; accountId: string }) {
    const { providerEventId, eventType, resourceData, environment, rawBody, accountId } = input;
    const attributes = resourceData?.attributes || {};
    const sources = new Map<string, OwnerRecord>();
    const addSource = async (providerRefundId: string) => {
      if (!providerRefundId.startsWith('ref_')) return;
      const owner = await this.owners.findByProviderId('refund', providerRefundId, environment);
      if (owner) sources.set(owner.resourceId, owner);
    };

    const isRefundResource = resourceData?.type === 'refund'
      && typeof resourceData.id === 'string' && resourceData.id.startsWith('ref_');
    const isPaymentResource = resourceData?.type === 'payment'
      && typeof resourceData.id === 'string' && resourceData.id.startsWith('pay_');
    if (isRefundResource) {
      await addSource(resourceData.id);
    }
    if (isPaymentResource && typeof attributes.refund_id === 'string') await addSource(attributes.refund_id);

    const providerPaymentId = isPaymentResource ? resourceData.id : undefined;
    if (isPaymentResource && typeof attributes.payment_id === 'string'
      && attributes.payment_id !== resourceData.id) {
      return { event: 'ignored', data: { eventType, updated: false } };
    }
    if (sources.size === 0 && providerPaymentId) {
      const payment = await this.owners.findByProviderId('payment', providerPaymentId, environment);
      const related = payment ? await this.owners.findWebhookRefundsByPaymentId(payment.resourceId, environment) : [];
      for (const owner of related) sources.set(owner.resourceId, owner);
    }
    if (sources.size === 0) {
      const refundedPaymentId = isRefundResource ? attributes.payment_id : providerPaymentId;
      if (typeof refundedPaymentId !== 'string' || !refundedPaymentId.startsWith('pay_')) {
        return { event: 'ignored', data: { eventType, updated: false } };
      }
      return this.adoptRefunds({ ...input, providerPaymentId: refundedPaymentId, isRefundResource });
    }

    const directRefund = isRefundResource;
    const updates: OwnerRecord[] = [];
    const refunds: NonNullable<VerifiedWebhook['refunds']> = [];
    for (const owner of sources.values()) {
      if ((owner.merchantAccountId ?? 'parent') !== accountId) continue;
      let fresh: Record<string, unknown>;
      if (directRefund && owner.providerResourceId === resourceData.id) {
        const status = typeof attributes.status === 'string' ? attributes.status
          : eventType === 'payment.refunded' ? 'succeeded' : undefined;
        if (!isRefundStatus(status)) continue;
        fresh = {
          refundId: owner.resourceId,
          ...(owner.snapshot.paymentId ? { paymentId: owner.snapshot.paymentId } : {}),
          status,
          ...(attributes.amount !== undefined ? { amount: attributes.amount } : {}),
          ...(attributes.currency ? { currency: attributes.currency } : {}),
          ...(attributes.reason ? { reason: attributes.reason } : {}),
          ...(attributes.updated_at ? { updatedAt: new Date(attributes.updated_at * 1000).toISOString() } : {}),
        };
      } else {
        if (isMockMode()) continue;
        const providerRefundId = owner.providerResourceId ?? owner.resourceId;
        const providerRefund = this.refundAccount
          ? await this.refunds.getRefund(providerRefundId, await this.refundAccount(owner))
          : await this.refunds.getRefund(providerRefundId);
        // The provider's IDs stay inside APICenter; the stored refund keeps APICenter's.
        fresh = { ...providerRefund, refundId: owner.resourceId, paymentId: owner.snapshot.paymentId };
        if (!isRefundStatus(fresh.status)) continue;
      }
      updates.push({ ...owner, status: String(fresh.status), snapshot: { ...owner.snapshot, ...fresh } });
      const refunded = Number(fresh.amount ?? owner.snapshot.amount);
      const paymentId = fresh.paymentId ?? owner.snapshot.paymentId;
      if (fresh.status === 'succeeded' && typeof paymentId === 'string' && Number.isSafeInteger(refunded) && refunded > 0) {
        refunds.push({ paymentId, refundId: owner.resourceId, refunded });
      }
    }
    if (!updates.length) return { event: 'ignored', data: { eventType, updated: false } };

    const applied = await this.owners.applyVerifiedWebhook({
      providerEventId,
      environment,
      eventType,
      payloadHash: crypto.createHash('sha256').update(rawBody).digest('hex'),
      receiptStatus: 'processed',
      updates,
      ...(refunds.length ? { refunds } : {}),
    });
    return { event: applied.duplicate ? 'duplicate' : 'processed',
      data: { eventType, updated: applied.duplicate ? 0 : updates.length } };
  }

  /**
   * Refunds of an APICenter payment that APICenter has no record of: made in the PayMongo dashboard, or
   * confirmed before the refund request stored its own record. Each is stored under a new APICenter ID
   * and, once succeeded, applied to the payout ledger, so a refunded payment's payee shares are cancelled
   * or clawed back. A refund that cannot be described is kept as needs_reconciliation, never dropped.
   */
  private async adoptRefunds(input: { providerEventId: string; eventType: string; resourceData: Unchecked;
    environment: 'test' | 'live'; rawBody: Buffer; accountId: string; providerPaymentId: string; isRefundResource: boolean }) {
    const { providerEventId, eventType, resourceData, environment, rawBody, accountId, providerPaymentId, isRefundResource } = input;
    const payment = await this.owners.findByProviderId('payment', providerPaymentId, environment);
    // Not a payment APICenter took: nothing of ours to settle.
    if (!payment || (payment.merchantAccountId ?? 'parent') !== accountId) {
      return { event: 'ignored', data: { eventType, updated: false } };
    }
    const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const updates: OwnerRecord[] = [];
    const refunds: NonNullable<VerifiedWebhook['refunds']> = [];
    for (const refund of refundObjects(resourceData, isRefundResource)) {
      const attributes = refund?.attributes || {};
      const status = typeof attributes.status === 'string' ? attributes.status
        : isRefundResource && eventType === 'payment.refunded' ? 'succeeded' : undefined;
      const amount = typeof attributes.amount === 'string' ? Number(attributes.amount) : attributes.amount;
      if (!isRefundStatus(status) || !Number.isSafeInteger(amount) || amount <= 0) continue;
      const refundId = await this.owners.publicIdFor('refund', refund.id, environment);
      updates.push({ tribeId: payment.tribeId, projectId: payment.projectId, consumerServiceId: payment.consumerServiceId,
        environment, merchantAccountId: payment.merchantAccountId ?? 'parent', resourceType: 'refund', resourceId: refundId,
        providerResourceId: refund.id, ...(payment.referenceId ? { referenceId: payment.referenceId } : {}), status,
        snapshot: { refundId, paymentId: payment.resourceId, status, amount,
          ...(attributes.currency ? { currency: attributes.currency } : {}),
          ...(attributes.reason ? { reason: attributes.reason } : {}),
          ...(attributes.created_at ? { createdAt: new Date(attributes.created_at * 1000).toISOString() } : {}),
          ...(attributes.updated_at ? { updatedAt: new Date(attributes.updated_at * 1000).toISOString() } : {}) } });
      if (status === 'succeeded') refunds.push({ paymentId: payment.resourceId, refundId, refunded: amount });
    }
    if (!updates.length) {
      const receiptNote = 'A refund of an APICenter payment could not be read from the webhook; the payout ledger was not updated.';
      const applied = await this.owners.applyVerifiedWebhook({ providerEventId, environment, eventType, payloadHash,
        receiptStatus: 'needs_reconciliation', receiptNote, updates: [] });
      if (!applied.duplicate) {
        console.warn(JSON.stringify({ type: 'apicenter_payment_webhook_needs_reconciliation', providerEventId, environment,
          paymentId: payment.resourceId, reason: receiptNote }));
      }
      return { event: applied.duplicate ? 'duplicate' : 'needs_reconciliation', data: { eventType, updated: 0 } };
    }
    const applied = await this.owners.applyVerifiedWebhook({ providerEventId, environment, eventType, payloadHash,
      receiptStatus: 'processed', updates, ...(refunds.length ? { refunds } : {}) });
    return { event: applied.duplicate ? 'duplicate' : 'processed',
      data: { eventType, updated: applied.duplicate ? 0 : updates.length } };
  }

  /** A failed attempt on an intent. One that has already succeeded keeps its status. */
  private async processIntentFailure(input: { providerEventId: string; environment: 'test' | 'live';
    source: OwnerRecord; payment: Unchecked; payload: Unchecked; rawBody: Buffer }) {
    const { providerEventId, environment, source, payment, payload, rawBody } = input;
    if (source.status === 'succeeded' || source.snapshot.status === 'succeeded') {
      return { event: 'ignored', data: { eventType: 'payment.failed', updated: false } };
    }
    const attributes = payment.attributes || {};
    const providerCode = typeof attributes.failed_code === 'string' ? attributes.failed_code : undefined;
    const reason = declineReason(providerCode);
    const lastPaymentError = { code: reason, message: declineMessage(reason),
      ...(providerCode ? { deprecatedProviderCode: providerCode } : {}) };
    const paymentId = await this.owners.publicIdFor('payment', payment.id, environment);
    const applied = await this.owners.applyVerifiedWebhook({
      providerEventId,
      environment,
      eventType: 'payment.failed',
      payloadHash: crypto.createHash('sha256').update(rawBody).digest('hex'),
      updates: [{ ...source, status: 'failed', snapshot: { ...source.snapshot, status: 'failed', lastPaymentError } }],
      ...this.intentEvent('payment.intent.failed', source, payment, paymentId, payload),
      // `source` was read before the transaction; a payment.paid applied since then must win.
      unlessCurrentStatus: { resourceType: 'intent', resourceId: source.resourceId, statuses: ['succeeded'],
        note: 'The intent had already succeeded; the failed attempt was not applied.' },
    });
    if (applied.superseded) return { event: 'ignored', data: { eventType: 'payment.failed', updated: false } };
    return { event: applied.duplicate ? 'duplicate' : 'processed',
      data: { eventType: 'payment.failed', updated: applied.duplicate ? 0 : 1, queued: applied.queued } };
  }

  /** APICenter's IDs for the provider's payments: existing ones are reused, new ones minted. */
  private async publicPaymentIds(environment: 'test' | 'live', providerIds: string[]): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    for (const providerId of providerIds) {
      if (!ids.has(providerId)) ids.set(providerId, await this.owners.publicIdFor('payment', providerId, environment));
    }
    return ids;
  }

  /** The owner record for a paid provider payment, under APICenter's payment ID. */
  private paymentRecord(source: OwnerRecord, payment: Unchecked, paymentId: string): OwnerRecord {
    return { ...source, resourceType: 'payment', resourceId: paymentId, providerResourceId: payment.id, status: 'paid',
      snapshot: { paymentId, status: 'paid', amount: payment.attributes.amount,
        currency: payment.attributes.currency, sourceId: source.resourceId } };
  }

  /** The event consumers receive when a payment on an intent succeeds or fails. */
  private intentEvent(eventType: 'payment.intent.paid' | 'payment.intent.failed', source: OwnerRecord, payment: Unchecked,
    paymentId: string, payload: Unchecked): Pick<VerifiedWebhook, 'outbox' | 'receiptStatus' | 'receiptNote'> {
    const attributes = payment?.attributes || {};
    const amount = Number(attributes.amount);
    if (!source.referenceId) {
      return { receiptStatus: 'needs_reconciliation',
        receiptNote: 'Payment intent owner has no merchant reference ID; no event was queued.' };
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return { receiptStatus: 'needs_reconciliation',
        receiptNote: 'Payment intent amount is missing or invalid; no event was queued.' };
    }
    const failed = eventType === 'payment.intent.failed';
    const createdAt = Number(payload.data.attributes?.created_at);
    return {
      receiptStatus: 'processed',
      outbox: {
        eventType,
        aggregateType: 'intent',
        aggregateId: source.resourceId,
        ownerTribeId: source.tribeId,
        ownerProjectId: source.projectId,
        consumerServiceId: source.consumerServiceId,
        referenceId: source.referenceId,
        payload: {
          ownerTribeId: source.tribeId,
          ownerProjectId: source.projectId,
          consumerServiceId: source.consumerServiceId,
          referenceId: source.referenceId,
          occurredAt: new Date(Number.isFinite(createdAt) && createdAt > 0 ? createdAt * 1000 : Date.now()).toISOString(),
          paymentIntentId: source.resourceId,
          paymentId,
          status: failed ? 'failed' : 'succeeded',
          amount,
          currency: String(attributes.currency || 'PHP').toUpperCase(),
          ...(failed ? { failureCode: declineReason(attributes.failed_code),
            failureMessage: declineMessage(declineReason(attributes.failed_code)) } : {}),
        },
      },
    };
  }

  /**
   * The event consumers receive for a paid checkout. A checkout that cannot be described completely is
   * still recorded as paid, but flagged for reconciliation instead of queueing an event the publisher rejects.
   */
  private checkoutPaidEvent(source: OwnerRecord, payment: Unchecked, paymentId: string, payload: Unchecked):
    Pick<VerifiedWebhook, 'outbox' | 'receiptStatus' | 'receiptNote'> {
    const amount = Number(payment.attributes.amount);
    if (!source.referenceId) {
      return { receiptStatus: 'needs_reconciliation',
        receiptNote: 'Checkout owner has no merchant reference ID; no event was queued.' };
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return { receiptStatus: 'needs_reconciliation',
        receiptNote: 'Paid checkout amount is missing or invalid; no event was queued.' };
    }
    const createdAt = Number(payload.data.attributes?.created_at);
    return {
      receiptStatus: 'processed',
      outbox: {
        eventType: 'payment.checkout.paid',
        aggregateType: 'checkout',
        aggregateId: source.resourceId,
        ownerTribeId: source.tribeId,
        ownerProjectId: source.projectId,
        consumerServiceId: source.consumerServiceId,
        referenceId: source.referenceId,
        payload: {
          ownerTribeId: source.tribeId,
          ownerProjectId: source.projectId,
          consumerServiceId: source.consumerServiceId,
          referenceId: source.referenceId,
          occurredAt: new Date(Number.isFinite(createdAt) && createdAt > 0 ? createdAt * 1000 : Date.now()).toISOString(),
          checkoutId: source.resourceId,
          paymentId,
          status: 'paid',
          amount,
          currency: String(payment.attributes.currency || 'PHP').toUpperCase(),
        },
      },
    };
  }
}
