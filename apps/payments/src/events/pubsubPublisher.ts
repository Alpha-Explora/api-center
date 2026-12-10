import crypto from 'node:crypto';
import type { PubSub, Topic } from '@google-cloud/pubsub';
import type { Unchecked } from '../shared/unchecked';

export type Environment = 'test' | 'live';

/** One outbox row as the dispatcher claims it. */
export type OutboxEvent = {
  id?: string;
  environment: string;
  provider?: string;
  providerEventId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion?: number | string | null;
  payload?: Record<string, Unchecked> | null;
  ownerTribeId?: string | null;
  ownerProjectId?: string | null;
  consumerServiceId?: string | null;
  referenceId?: string | null;
  createdAt?: string | Date | null;
  attempts?: number;
  maxAttempts?: number;
  claimToken?: string;
};

export type PublishResult = { published: boolean; disabled?: boolean; messageId?: string };
export type PublishFn = (event: OutboxEvent) => Promise<PublishResult | { published?: boolean; disabled?: boolean; messageId?: string }>;

type CachedPublisher = { client: PubSub; publisher: Topic };
const publisherCache = new Map<string, CachedPublisher>();

function getPublisher(environment: string): Topic | null {
  if (!hasPaymentEventTopic(environment)) return null;
  const cached = publisherCache.get(environment);
  if (cached) return cached.publisher;

  // Loaded on first use so runtimes without a topic never load the Pub/Sub client.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- a lazy require keeps the client off the startup path
  const { PubSub: PubSubClient } = require('@google-cloud/pubsub') as typeof import('@google-cloud/pubsub');
  const client = new PubSubClient({ projectId: process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT });
  const publisher = client.topic(paymentEventTopicName(environment));
  publisherCache.set(environment, { client, publisher });
  return publisher;
}

export function paymentEventTopicName(environment: string): string {
  return process.env[`APICENTER_PAYMENT_EVENTS_TOPIC_${environment.toUpperCase()}`]?.trim()
    || `apicenter.payment-events.${environment}`;
}

export function hasPaymentEventTopic(environment: string): boolean {
  return Boolean(process.env[`APICENTER_PAYMENT_EVENTS_TOPIC_${environment.toUpperCase()}`]?.trim());
}

function omitUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

export function publicEventId(providerEventId: unknown): string {
  const value = String(providerEventId || '');
  if (value.startsWith('evt_')) return value;
  return `evt_${crypto.createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

// Owner records call a payment intent "intent"; the public contract calls it "payment_intent".
const PUBLIC_AGGREGATE_TYPES: Record<string, string> = { intent: 'payment_intent' };

export type CanonicalPaymentEvent = {
  eventId: string;
  contractVersion: '2.0';
  eventType: string;
  environment: string;
  organizationId: string;
  projectId: string;
  applicationId: string;
  referenceId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  correlationId?: string;
  data: Record<string, unknown>;
};

/**
 * The public payment event (contract 2.0) for an outbox row. Internally a resource's owner is stored
 * as owner_tribe_id (the organization) and consumer_service_id (the application that created it).
 */
export function toCanonicalPaymentEvent(event: OutboxEvent): CanonicalPaymentEvent {
  const payload = event?.payload || {};
  const applicationId = event.consumerServiceId || payload.consumerServiceId;
  const organizationId = payload.ownerTribeId || event.ownerTribeId;
  const projectId = payload.ownerProjectId || event.ownerProjectId;
  const referenceId = payload.referenceId;
  if (!event.providerEventId) throw new Error('Payment event providerEventId is required');
  if (!event.eventType) throw new Error('Payment event eventType is required');
  if (!['test', 'live'].includes(event.environment)) throw new Error('Payment event environment must be test or live');
  if (!event.aggregateType || !event.aggregateId) throw new Error('Payment event aggregate identity is required');
  if (!organizationId) throw new Error('Payment event organization is required');
  if (!projectId) throw new Error('Payment event project is required');
  if (!applicationId) throw new Error('Payment event application is required');
  if (!referenceId) throw new Error('Payment event referenceId is required');

  const aggregateVersion = Number(event.aggregateVersion || 1);
  if (!Number.isInteger(aggregateVersion) || aggregateVersion < 1) throw new Error('Payment event aggregateVersion must be a positive integer');
  if (['payment.checkout.paid', 'payment.intent.paid', 'payment.intent.failed', 'payment.allocation.held'].includes(event.eventType) && !payload.amount) {
    throw new Error(`${event.eventType} event amount is required`);
  }

  return {
    eventId: publicEventId(event.providerEventId),
    contractVersion: '2.0',
    eventType: event.eventType,
    environment: event.environment,
    organizationId,
    projectId,
    applicationId,
    referenceId,
    aggregateType: PUBLIC_AGGREGATE_TYPES[event.aggregateType] || event.aggregateType,
    aggregateId: event.aggregateId,
    aggregateVersion,
    occurredAt: payload.occurredAt || (event.createdAt ? new Date(event.createdAt).toISOString() : new Date().toISOString()),
    ...(payload.correlationId ? { correlationId: publicEventId(payload.correlationId) } : {}),
    data: omitUndefined({
      status: payload.status,
      checkoutId: payload.checkoutId,
      paymentIntentId: payload.paymentIntentId,
      subscriptionId: payload.subscriptionId,
      invoiceId: payload.invoiceId,
      paymentId: payload.paymentId,
      refundId: payload.refundId,
      allocationId: payload.allocationId,
      payeeId: payload.payeeId,
      onboardingId: payload.onboardingId,
      attempts: payload.attempts,
      payoutId: payload.payoutId,
      amount: payload.amount,
      currency: payload.currency,
      failureCode: payload.failureCode,
      failureMessage: payload.failureMessage,
      net: payload.net,
      fee: payload.fee,
      trigger: payload.trigger,
    }),
  };
}

export async function publishPaymentEvent(event: OutboxEvent,
  { topic: providedTopic }: { topic?: Pick<Topic, 'publishMessage'> } = {}): Promise<PublishResult> {
  const topic = providedTopic || getPublisher(event.environment);
  if (!topic) return { published: false, disabled: true };

  const canonicalEvent = toCanonicalPaymentEvent(event);
  const messageId = await topic.publishMessage({
    json: canonicalEvent,
    attributes: {
      eventId: canonicalEvent.eventId,
      eventType: canonicalEvent.eventType,
      contractVersion: canonicalEvent.contractVersion,
      environment: canonicalEvent.environment,
      aggregateType: canonicalEvent.aggregateType,
      aggregateId: canonicalEvent.aggregateId,
      aggregateVersion: String(canonicalEvent.aggregateVersion),
      organizationId: canonicalEvent.organizationId,
      projectId: canonicalEvent.projectId,
      applicationId: canonicalEvent.applicationId,
      // Each destination's Pub/Sub subscription filters on this attribute.
      consumerServiceId: canonicalEvent.applicationId,
      referenceId: canonicalEvent.referenceId,
    },
  });
  return { published: true, messageId };
}

/** Close every cached Pub/Sub client so a short-lived job can exit. */
export async function closePaymentEventPublishers(): Promise<void> {
  await Promise.all([...publisherCache.values()].map(({ client }) => client.close()));
  publisherCache.clear();
}
