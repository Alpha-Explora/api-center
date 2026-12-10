import { Webhook } from 'standardwebhooks';
import twilio from 'twilio';
import { DeliveryWebhookController } from '../../../../apps/gateway/src/domains/gateway-proxy/shared-services/delivery-webhook.controller';
import { NotFoundError, UnauthorizedError } from '../../../../apps/gateway/src/shared/errors';

jest.mock('../../../../apps/gateway/src/shared/proxy/cloud-run-auth', () => ({
  getCloudRunAuthorizationHeader: jest.fn().mockResolvedValue(undefined),
}));

describe('DeliveryWebhookController', () => {
  const resendSecret = `whsec_${Buffer.from('resend-test-secret').toString('base64')}`;
  const twilioAuthToken = 'twilio-test-token';
  const callbackUrl = 'https://api-center.example.test/api/v1/webhooks/twilio';
  const routing = {
    resolve: jest.fn((serviceId: string, environment: string) => ({ sharedServiceId: serviceId, environment, targetUrl: `https://${serviceId}.example.test/` })),
  };
  const config = {
    deliveryWebhooks: { resendWebhookSecret: resendSecret, twilioAuthToken, twilioStatusCallbackUrl: callbackUrl, deliveryEventsToken: 'delivery-events-token' },
    isProduction: false,
  };
  let controller: DeliveryWebhookController;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new DeliveryWebhookController(routing as any, config as any);
    fetchMock = jest.fn().mockResolvedValue({ ok: true, text: async () => '{"received":true}' });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('verifies and forwards a valid Resend delivery event', async () => {
    const body = Buffer.from(JSON.stringify({ type: 'email.delivered', data: { email_id: 're_123' } }));
    const id = 'evt_resend_123';
    const now = new Date();
    const signature = new Webhook(resendSecret).sign(id, now, body);
    const result = await controller.receive('resend', {
      rawBody: body,
      headers: {
        'svix-id': id,
        'svix-timestamp': String(Math.floor(now.getTime() / 1000)),
        'svix-signature': signature,
      },
    } as any);

    expect(result).toEqual({ received: true });
    expect(fetchMock).toHaveBeenCalledWith('https://email.example.test/delivery-events', expect.objectContaining({
      body: JSON.stringify({
        provider: 'resend',
        providerEventId: id,
        messageId: 're_123',
        status: 'delivered',
        payload: { type: 'email.delivered', data: { email_id: 're_123' } },
      }),
    }));
    // A hung runtime must not hold the provider's callback open.
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    // The runtime's /delivery-events refuses a request without the internal token.
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ 'X-APICenter-Internal-Token': 'delivery-events-token' });
  });

  describe('the internal delivery token', () => {
    function resendRequest() {
      const body = Buffer.from(JSON.stringify({ type: 'email.delivered', data: { email_id: 're_456' } }));
      const id = 'evt_resend_456';
      const now = new Date();
      return {
        rawBody: body,
        headers: { 'svix-id': id, 'svix-timestamp': String(Math.floor(now.getTime() / 1000)), 'svix-signature': new Webhook(resendSecret).sign(id, now, body) },
      } as any;
    }

    it('refuses to forward in production while the token is unset, so the provider retries', async () => {
      const unset = { ...config, deliveryWebhooks: { ...config.deliveryWebhooks, deliveryEventsToken: '' }, isProduction: true };
      await expect(new DeliveryWebhookController(routing as any, unset as any).receive('resend', resendRequest())).rejects.toMatchObject({ status: 503 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('forwards without the header outside production while the token is unset', async () => {
      const unset = { ...config, deliveryWebhooks: { ...config.deliveryWebhooks, deliveryEventsToken: '' } };
      await new DeliveryWebhookController(routing as any, unset as any).receive('resend', resendRequest());
      expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-APICenter-Internal-Token');
    });

    it('answers 502 when the runtime refuses the token, so the provider retries', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => '' });
      await expect(controller.receive('resend', resendRequest())).rejects.toMatchObject({ status: 502 });
    });
  });

  it('rejects a Resend event with an invalid signature before forwarding', async () => {
    await expect(controller.receive('resend', {
      rawBody: Buffer.from('{"type":"email.delivered","data":{"email_id":"re_123"}}'),
      headers: { 'svix-id': 'evt_bad', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,bad' },
    } as any)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('verifies and forwards a valid Twilio status callback', async () => {
    const params = { MessageSid: 'SM123', MessageStatus: 'delivered', To: '+15550000000' };
    const signature = twilio.getExpectedTwilioSignature(twilioAuthToken, callbackUrl, params);
    const result = await controller.receive('twilio', {
      originalUrl: '/api/v1/webhooks/twilio',
      headers: { 'x-twilio-signature': signature },
      body: params,
    } as any);

    expect(result).toEqual({ received: true });
    expect(fetchMock).toHaveBeenCalledWith('https://sms.example.test/delivery-events', expect.objectContaining({
      body: expect.stringContaining('"messageId":"SM123"'),
    }));
  });

  it('rejects a Twilio callback with an invalid signature before forwarding', async () => {
    await expect(controller.receive('twilio', {
      originalUrl: '/api/v1/webhooks/twilio',
      headers: { 'x-twilio-signature': 'invalid' },
      body: { MessageSid: 'SM123', MessageStatus: 'delivered' },
    } as any)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a provider it has no normalizer for', async () => {
    await expect(controller.receive('unknown-provider', { headers: {}, body: {} } as any)).rejects.toBeInstanceOf(NotFoundError);
    await expect(controller.receive('__proto__', { headers: {}, body: {} } as any)).rejects.toBeInstanceOf(NotFoundError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
