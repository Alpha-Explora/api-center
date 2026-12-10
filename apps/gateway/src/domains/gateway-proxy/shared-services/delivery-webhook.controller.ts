import { Controller, HttpCode, Param, Post, RawBodyRequest, Req } from '@nestjs/common';
import type { Request } from 'express';
import { BadGatewayError, NotFoundError, ServiceUnavailableError, ValidationError } from '@shared/errors';
import { ConfigService } from '@config/config.service';
import { SharedServiceRoutingService } from './shared-service-routing.service';
import { getCloudRunAuthorizationHeader } from '@shared/proxy/cloud-run-auth';
import { DELIVERY_STATUS_NORMALIZERS, type DeliveryEvent } from './delivery-status-normalizers';

/** How long the owning runtime has to accept a delivery event before the provider is told to retry. */
export const DELIVERY_EVENT_FORWARD_TIMEOUT_MS = 10_000;
/** The runtimes' /delivery-events refuse a request without this header carrying APICENTER_DELIVERY_EVENTS_TOKEN. */
export const DELIVERY_EVENTS_TOKEN_HEADER = 'X-APICenter-Internal-Token';

/**
 * Provider delivery-status callbacks: POST /api/v1/webhooks/:provider. The provider's normalizer verifies
 * and translates the callback; the owning runtime receives APICenter's delivery event at /delivery-events.
 */
@Controller('webhooks')
export class DeliveryWebhookController {
  constructor(private readonly routing: SharedServiceRoutingService, private readonly config: ConfigService) {}

  @Post(':provider')
  @HttpCode(200)
  async receive(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>) {
    const normalizer = Object.hasOwn(DELIVERY_STATUS_NORMALIZERS, provider) ? DELIVERY_STATUS_NORMALIZERS[provider] : undefined;
    if (!normalizer) throw new NotFoundError('Unknown delivery webhook provider');
    const event = normalizer.normalize(req, this.config);
    if (!event) return { received: true, ignored: true };
    return this.forward(normalizer.serviceId, provider, event);
  }

  private async forward(serviceId: 'email' | 'sms', provider: string, event: DeliveryEvent) {
    // Delivery events are provider callbacks; the runtime serves both environments.
    let upstream: string;
    try {
      upstream = this.routing.resolve(serviceId, 'live').targetUrl.replace(/\/+$/, '');
    } catch {
      throw new NotFoundError(`${serviceId} runtime is not configured`);
    }
    const token = this.config.deliveryWebhooks.deliveryEventsToken;
    // Without the token a production runtime refuses the event; 503 makes the provider retry once it is set.
    if (!token && this.config.isProduction) throw new ServiceUnavailableError('Delivery events are not configured');
    const authorization = await getCloudRunAuthorizationHeader(upstream);
    let response: globalThis.Response;
    try {
      response = await fetch(`${upstream}/delivery-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { [DELIVERY_EVENTS_TOKEN_HEADER]: token } : {}),
          ...(authorization ? { Authorization: authorization } : {}),
        },
        // `messageId` is the provider's message ID; the runtime resolves it to APICenter's.
        body: JSON.stringify({ provider, providerEventId: event.providerEventId, messageId: event.providerMessageId,
          status: event.status, payload: event.payload }),
        signal: AbortSignal.timeout(DELIVERY_EVENT_FORWARD_TIMEOUT_MS),
      });
    } catch {
      throw new BadGatewayError(`${serviceId} webhook runtime is unavailable`);
    }
    if (!response.ok) {
      // A refused token is the gateway's configuration, not the provider's event: answer 502 so it retries.
      if (response.status >= 500 || response.status === 401 || response.status === 403) {
        throw new BadGatewayError(`${serviceId} runtime rejected a verified delivery event`);
      }
      throw new ValidationError(`${serviceId} runtime rejected a verified delivery event`);
    }
    const text = await response.text();
    if (!text) return { received: true };
    try { return JSON.parse(text); } catch { return { received: true }; }
  }
}
