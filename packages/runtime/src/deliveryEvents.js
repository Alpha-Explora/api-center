// The internal route a sending runtime receives provider delivery events on. The gateway verifies the
// provider's signature, translates the callback into an APICenter delivery event, and posts it here with
// the internal delivery token. The runtime checks that token itself rather than relying on network policy.
const { fail } = require('./app');
const { tokenMatches } = require('./adminToken');

const DELIVERY_EVENTS_TOKEN_HEADER = 'X-APICenter-Internal-Token';
const DELIVERY_EVENTS_TOKEN_ENV = 'APICENTER_DELIVERY_EVENTS_TOKEN';

/**
 * Express handler for POST /delivery-events.
 *
 * - `expectedToken`: the shared internal token (APICENTER_DELIVERY_EVENTS_TOKEN). When it is set, a request
 *   must carry it in X-APICenter-Internal-Token. Production refuses every event while it is unset.
 * - `statuses`: the delivery statuses this runtime records.
 * - `defaultProvider`: the provider assumed for events from gateways that predate the `provider` field.
 * - `apply(event)`: records the event and returns `{ duplicate }`; it throws while the message is not yet recorded.
 */
function createDeliveryEventsHandler({ expectedToken, statuses, defaultProvider, apply, label, production = process.env.NODE_ENV === 'production' }) {
  const validStatuses = new Set(statuses);
  return async (req, res) => {
    if (!expectedToken) {
      if (production) {
        return fail(res, 503, 'DELIVERY_EVENTS_NOT_CONFIGURED', `${label} delivery events are not configured`);
      }
    } else if (!tokenMatches(req.get(DELIVERY_EVENTS_TOKEN_HEADER), expectedToken)) {
      return fail(res, 401, 'DELIVERY_EVENTS_UNAUTHORIZED', 'The internal delivery token is missing or invalid');
    }

    const event = req.body || {};
    if (typeof event.providerEventId !== 'string' || !event.providerEventId ||
        typeof event.messageId !== 'string' || !event.messageId ||
        typeof event.status !== 'string' || !validStatuses.has(event.status) ||
        !event.payload || typeof event.payload !== 'object') {
      return fail(res, 400, 'INVALID_DELIVERY_EVENT', `${label} delivery event is invalid`);
    }
    try {
      // `messageId` is the provider's message ID; the store resolves it to APICenter's.
      const provider = typeof event.provider === 'string' && event.provider ? event.provider : defaultProvider;
      const result = await apply({ providerEventId: event.providerEventId, provider,
        providerMessageId: event.messageId, status: event.status, payload: event.payload });
      return res.status(200).json({ received: true, ...result });
    } catch {
      return fail(res, 503, `${label.toUpperCase()}_MESSAGE_PENDING`, `${label} delivery event could not be applied yet`);
    }
  };
}

module.exports = { createDeliveryEventsHandler, DELIVERY_EVENTS_TOKEN_HEADER, DELIVERY_EVENTS_TOKEN_ENV };
