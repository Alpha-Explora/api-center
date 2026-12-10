import { publishPaymentEvent, type OutboxEvent, type PublishFn } from './pubsubPublisher';

/** Re-publish a committed outbox snapshot without changing its canonical event ID. */
export async function replayPaymentEvent(event: OutboxEvent, { publish = publishPaymentEvent }: { publish?: PublishFn } = {}) {
  if (!event || typeof event !== 'object') throw new Error('Payment event is required for replay');
  if (!event.providerEventId) throw new Error('Payment event providerEventId is required for replay');
  if (!event.aggregateVersion) throw new Error('Payment event aggregateVersion is required for replay');
  return publish(event);
}
