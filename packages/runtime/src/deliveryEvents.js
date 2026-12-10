const { fail } = require('./app');
const { tokenMatches } = require('./adminToken');

const DELIVERY_EVENTS_TOKEN_HEADER = 'X-APICenter-Internal-Token';
const DELIVERY_EVENTS_TOKEN_ENV = 'APICENTER_DELIVERY_EVENTS_TOKEN';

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
