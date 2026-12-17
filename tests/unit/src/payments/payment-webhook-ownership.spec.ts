import { createHmac } from 'node:crypto';
import { DEFAULT_WEBHOOK_TOLERANCE_SECONDS, WebhooksService } from '../../../../apps/payments/src/features/webhooks/webhooks.service';
import { PaymentOwnerStore } from '../../../../apps/payments/src/shared/payment-owner-store';

const PAYMENT_ID = /^pay_[0-9a-hjkmnp-tv-z]{26}$/;

describe('verified payment ownership', () => {
  const owner = { tribeId: 'tribe-a', projectId: 'project-a', consumerServiceId: 'service-a', environment: 'test' as const };

  async function payment(owners: PaymentOwnerStore, providerId: string, context: typeof owner) {
    const found = await owners.findByProviderId('payment', providerId, context.environment);
    return owners.assertOwned('payment', found?.resourceId ?? providerId, context);
  }
  const previousSecret = process.env.PAYMONGO_TEST_WEBHOOK_SECRET;

  beforeEach(() => { process.env.PAYMONGO_TEST_WEBHOOK_SECRET = 'test-webhook-secret'; });
  afterAll(() => {
    if (previousSecret === undefined) delete process.env.PAYMONGO_TEST_WEBHOOK_SECRET;
    else process.env.PAYMONGO_TEST_WEBHOOK_SECRET = previousSecret;
  });

  function signed(payload: unknown, secret = 'test-webhook-secret') {
    const rawBody = Buffer.from(JSON.stringify(payload));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
    return { rawBody, signatureHeader: `t=${timestamp},te=${signature}`, environment: 'test' };
  }

  it('requires a signed live parent event and storage for deposit processing', async () => {
    const old=process.env.PAYMONGO_LIVE_WEBHOOK_SECRET;
    process.env.PAYMONGO_LIVE_WEBHOOK_SECRET='test-webhook-secret';
    const payload={data:{id:'evt_live',attributes:{livemode:true,type:'payout.deposited',data:{type:'payout',id:'po_deposit'}}}};
    const options=signed(payload);
    const live={...options,signatureHeader:options.signatureHeader.replace('te=','li='),environment:'live'};
    const owners=new PaymentOwnerStore('');
    const service=new WebhooksService(owners);
    try {
      await expect(service.processWebhook(payload,{...live,signatureHeader:'invalid'})).rejects.toMatchObject({statusCode:401});
      await expect(service.processWebhook(payload,live)).rejects.toMatchObject({code:'STORAGE_REQUIRED'});
      const test={data:{...payload.data,attributes:{...payload.data.attributes,livemode:false}}};
      await expect(service.processWebhook(test,signed(test))).resolves.toMatchObject({event:'ignored'});
    } finally {
      if(old===undefined) delete process.env.PAYMONGO_LIVE_WEBHOOK_SECRET;
      else process.env.PAYMONGO_LIVE_WEBHOOK_SECRET=old;
    }
  });

  it('accepts a child payment only with its account and signing secret', async () => {
    const owners = new PaymentOwnerStore('');
    await owners.save({ ...owner, resourceType: 'intent', resourceId: 'pi_child', providerResourceId: 'pi_child', merchantAccountId: 'org_child', snapshot: {} });
    const payload = { data: { id: 'evt_child', attributes: { type: 'payment.paid', livemode: false,
      data: { id: 'pay_child', type: 'payment', attributes: { payment_intent_id: 'pi_child', status: 'paid' } } } } };
    const secrets = new Map([['org_child', 'child-secret'], ['org_other', 'other-secret']]);
    const service = new WebhooksService(owners, undefined, undefined, undefined, (account) => secrets.get(account));

    await expect(service.processWebhook(payload, signed(payload))).resolves.toMatchObject({ event: 'ignored' });
    await expect(service.processWebhook(payload, { ...signed(payload), accountId: 'org_child' })).rejects.toMatchObject({ statusCode: 401 });
    await expect(service.processWebhook(payload, { ...signed(payload, 'other-secret'), accountId: 'org_other' }))
      .resolves.toMatchObject({ event: 'ignored' });
    await expect(service.processWebhook(payload, { ...signed(payload, 'child-secret'), accountId: 'org_child' }))
      .resolves.toMatchObject({ event: 'processed' });
    await expect(payment(owners, 'pay_child', owner)).resolves.toMatchObject({ merchantAccountId: 'org_child' });
  });

  it('records a paid checkout payment for its source tribe only', async () => {
    const owners = new PaymentOwnerStore('');
    await owners.save({ ...owner, resourceType: 'checkout', resourceId: 'chk_123', providerResourceId: 'cs_123', referenceId: 'ORDER-0',
      snapshot: { checkoutId: 'chk_123' } });
    const payload = { data: { id: 'evt_paid_1', attributes: { type: 'checkout_session.payment.paid', livemode: false,
      data: { id: 'cs_123', attributes: { payments: [{ id: 'pay_123', type: 'payment',
        attributes: { status: 'paid', amount: 10000, currency: 'PHP' } }] } } } } };
    await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
      .resolves.toMatchObject({ data: { updated: 1 } });
    await expect(payment(owners, 'pay_123', owner))
      .resolves.toMatchObject({ snapshot: { paymentId: expect.stringMatching(PAYMENT_ID) } });
    await expect(owners.assertOwned('checkout', 'chk_123', owner))
      .resolves.toMatchObject({ snapshot: { status: 'paid', paymentId: (await payment(owners, 'pay_123', owner)).resourceId } });
    await expect(payment(owners, 'pay_123', { ...owner, tribeId: 'tribe-b' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps the project of the checkout a webhook updates and hides that payment from another project', async () => {
    const owners = new PaymentOwnerStore('');
    await owners.save({ ...owner, resourceType: 'checkout', resourceId: 'chk_123', providerResourceId: 'cs_123', referenceId: 'ORDER-0',
      snapshot: { checkoutId: 'chk_123' } });
    const payload = { data: { id: 'evt_paid_project', attributes: { type: 'checkout_session.payment.paid', livemode: false,
      data: { id: 'cs_123', attributes: { payments: [{ id: 'pay_123', type: 'payment',
        attributes: { status: 'paid', amount: 10000, currency: 'PHP' } }] } } } } };
    await new WebhooksService(owners).processWebhook(payload, signed(payload));

    await expect(payment(owners, 'pay_123', owner))
      .resolves.toMatchObject({ projectId: 'project-a' });
    await expect(payment(owners, 'pay_123', { ...owner, projectId: 'project-b' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects forged and mismatched events without recording a payment', async () => {
    const owners = new PaymentOwnerStore('');
    await owners.save({ ...owner, resourceType: 'intent', resourceId: 'pi_123', providerResourceId: 'pi_123', snapshot: {} });
    const payload = { data: { id: 'evt_paid_2', attributes: { type: 'payment.paid', livemode: false,
      data: { id: 'pay_456', type: 'payment', attributes: { payment_intent_id: 'pi_123', status: 'paid' } } } } };
    await expect(new WebhooksService(owners).processWebhook(payload, {
      ...signed(payload), signatureHeader: `t=${Math.floor(Date.now() / 1000)},te=` + '0'.repeat(64),
    })).rejects.toMatchObject({ statusCode: 401 });
    await expect(payment(owners, 'pay_456', owner)).rejects.toMatchObject({ statusCode: 404 });
    await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
      .resolves.toMatchObject({ data: { updated: 1 } });
  });

  describe('payment event outbox', () => {
    const checkoutPaid = (eventId: string, amount = 10000) => ({ data: { id: eventId, attributes: {
      type: 'checkout_session.payment.paid', livemode: false, created_at: 1760000000,
      data: { id: 'cs_123', attributes: { payments: [{ id: 'pay_123', type: 'payment',
        attributes: { status: 'paid', amount, currency: 'php' } }] } } } } });

    async function ownersWithCheckout(referenceId: string | null = 'ORDER-1') {
      const owners = new PaymentOwnerStore('');
      await owners.save({ ...owner, resourceType: 'checkout', resourceId: 'chk_123', providerResourceId: 'cs_123', referenceId: referenceId ?? undefined,
        snapshot: { checkoutId: 'chk_123' } });
      return owners;
    }

    it('queues one paid-checkout event with the owner identity and the checkout version', async () => {
      const owners = await ownersWithCheckout();
      const payload = checkoutPaid('evt_1');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'processed', data: { updated: 1, queued: true } });

      expect(owners.queuedEvents()).toEqual([expect.objectContaining({
        providerEventId: 'evt_1', eventType: 'payment.checkout.paid', aggregateType: 'checkout',
        aggregateId: 'chk_123', aggregateVersion: 2, ownerTribeId: 'tribe-a', ownerProjectId: 'project-a',
        consumerServiceId: 'service-a', referenceId: 'ORDER-1',
        payload: expect.objectContaining({ checkoutId: 'chk_123', paymentId: expect.stringMatching(PAYMENT_ID), amount: 10000,
          currency: 'PHP', status: 'paid', occurredAt: '2025-10-09T08:53:20.000Z' }),
      })]);
    });

    it('does not update state or queue a second event when a provider event is delivered twice', async () => {
      const owners = await ownersWithCheckout();
      const webhooks = new WebhooksService(owners);
      const payload = checkoutPaid('evt_1');
      await webhooks.processWebhook(payload, signed(payload));

      await expect(webhooks.processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'duplicate', data: { updated: 0, queued: false } });
      expect(owners.queuedEvents()).toHaveLength(1);
      await expect(owners.assertOwned('checkout', 'chk_123', owner))
        .resolves.toMatchObject({ aggregateVersion: 2 });
    });

    it('rejects a provider event ID reused with different content', async () => {
      const owners = await ownersWithCheckout();
      const webhooks = new WebhooksService(owners);
      const first = checkoutPaid('evt_1');
      await webhooks.processWebhook(first, signed(first));

      const tampered = checkoutPaid('evt_1', 99900);
      await expect(webhooks.processWebhook(tampered, signed(tampered)))
        .rejects.toMatchObject({ statusCode: 409, code: 'WEBHOOK_REPLAY_MISMATCH' });
      expect(owners.queuedEvents()).toHaveLength(1);
    });

    it('marks the checkout paid but queues nothing when it has no merchant reference', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const owners = await ownersWithCheckout(null);
        const payload = checkoutPaid('evt_1');
        await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
          .resolves.toMatchObject({ data: { updated: 1, queued: false } });

        expect(owners.queuedEvents()).toHaveLength(0);
        await expect(owners.assertOwned('checkout', 'chk_123', owner))
          .resolves.toMatchObject({ snapshot: { status: 'paid' } });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('needs_reconciliation'));
      } finally { warn.mockRestore(); }
    });

    const intentPayment = (eventId: string, type: 'payment.paid' | 'payment.failed') => ({ data: { id: eventId,
      attributes: { type, livemode: false, created_at: 1760000000, data: { id: 'pay_456', type: 'payment',
        attributes: { payment_intent_id: 'pi_123', amount: 5000, currency: 'PHP',
          ...(type === 'payment.paid' ? { status: 'paid' }
            : { status: 'failed', failed_code: 'payment_cancelled', failed_message: 'Cancelled in GCash' }) } } } } });

    async function ownersWithIntent() {
      const owners = new PaymentOwnerStore('');
      await owners.save({ ...owner, resourceType: 'intent', resourceId: 'pi_123', providerResourceId: 'pi_123', referenceId: 'BOOKING-1',
        snapshot: { paymentIntentId: 'pi_123', status: 'awaiting_next_action' } });
      return owners;
    }

    it('queues payment.intent.paid when a payment on an intent succeeds', async () => {
      const owners = await ownersWithIntent();
      const payload = intentPayment('evt_2', 'payment.paid');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ data: { updated: 1, queued: true } });
      expect(owners.queuedEvents()).toEqual([expect.objectContaining({
        eventType: 'payment.intent.paid', aggregateType: 'intent', aggregateId: 'pi_123', aggregateVersion: 2,
        referenceId: 'BOOKING-1', consumerServiceId: 'service-a',
        payload: expect.objectContaining({ paymentIntentId: 'pi_123', paymentId: expect.stringMatching(PAYMENT_ID), status: 'succeeded',
          amount: 5000, currency: 'PHP' }),
      })]);
      await expect(owners.assertOwned('intent', 'pi_123', owner)).resolves.toMatchObject({ snapshot: { status: 'succeeded' } });
    });

    it('marks the intent failed and queues payment.intent.failed with the reason', async () => {
      const owners = await ownersWithIntent();
      const payload = intentPayment('evt_3', 'payment.failed');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'processed', data: { updated: 1, queued: true } });
      expect(owners.queuedEvents()).toEqual([expect.objectContaining({
        eventType: 'payment.intent.failed', aggregateId: 'pi_123',
        payload: expect.objectContaining({ status: 'failed', failureCode: 'cancelled_by_payer',
          failureMessage: 'The payer cancelled the payment.' }),
      })]);
      await expect(owners.assertOwned('intent', 'pi_123', owner)).resolves.toMatchObject({
        snapshot: { status: 'failed', lastPaymentError: { code: 'cancelled_by_payer', message: 'The payer cancelled the payment.' } } });
    });

    it('keeps a succeeded intent succeeded when a failure for it arrives late', async () => {
      const owners = await ownersWithIntent();
      const webhooks = new WebhooksService(owners);
      const paidEvent = intentPayment('evt_4', 'payment.paid');
      await webhooks.processWebhook(paidEvent, signed(paidEvent));
      const failedEvent = intentPayment('evt_5', 'payment.failed');
      await expect(webhooks.processWebhook(failedEvent, signed(failedEvent))).resolves.toMatchObject({ event: 'ignored' });
      expect(owners.queuedEvents().map((event) => event.eventType)).toEqual(['payment.intent.paid']);
      await expect(owners.assertOwned('intent', 'pi_123', owner)).resolves.toMatchObject({ snapshot: { status: 'succeeded' } });
    });

    it('re-checks the intent under the transaction when a failure races a payment', async () => {
      const owners = await ownersWithIntent();
      const webhooks = new WebhooksService(owners);
      const failedEvent = intentPayment('evt_6', 'payment.failed');
      const paidEvent = intentPayment('evt_7', 'payment.paid');
      const stale = await owners.assertOwned('intent', 'pi_123', owner);
      const read = jest.spyOn(owners, 'findByProviderId');
      read.mockImplementationOnce(async () => {
        read.mockRestore();
        await webhooks.processWebhook(paidEvent, signed(paidEvent));
        return { ...stale, status: 'awaiting_payment_method', snapshot: { ...stale.snapshot, status: 'awaiting_payment_method' } };
      });
      await expect(webhooks.processWebhook(failedEvent, signed(failedEvent))).resolves.toMatchObject({ event: 'ignored' });
      expect(owners.queuedEvents().map((event) => event.eventType)).toEqual(['payment.intent.paid']);
      await expect(owners.assertOwned('intent', 'pi_123', owner)).resolves.toMatchObject({ status: 'succeeded' });
      await expect(webhooks.processWebhook(failedEvent, signed(failedEvent))).resolves.toMatchObject({ event: 'ignored' });
    });

    it('never lets a later save move a succeeded intent or a paid checkout back', async () => {
      const owners = await ownersWithIntent();
      const webhooks = new WebhooksService(owners);
      const paidEvent = intentPayment('evt_8', 'payment.paid');
      await webhooks.processWebhook(paidEvent, signed(paidEvent));
      const paid = await owners.assertOwned('intent', 'pi_123', owner);
      await owners.save({ ...paid, status: 'awaiting_next_action', snapshot: { ...paid.snapshot, status: 'awaiting_next_action' } });
      await expect(owners.assertOwned('intent', 'pi_123', owner)).resolves.toMatchObject({ status: 'succeeded' });

      await owners.save({ ...owner, resourceType: 'checkout', resourceId: 'chk_paid', status: 'paid', snapshot: { status: 'paid' } });
      await owners.save({ ...owner, resourceType: 'checkout', resourceId: 'chk_paid', status: 'cancelled', snapshot: { status: 'cancelled' } });
      await expect(owners.assertOwned('checkout', 'chk_paid', owner)).resolves.toMatchObject({ status: 'paid' });
    });

    it('rejects a signed event that has no event ID', async () => {
      const owners = await ownersWithCheckout();
      const payload = { data: { attributes: checkoutPaid('x').data.attributes } };
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_WEBHOOK_EVENT' });
    });
  });

  describe('signature timestamp', () => {
    function signedAt(payload: unknown, timestamp: number) {
      const rawBody = Buffer.from(JSON.stringify(payload));
      const signature = createHmac('sha256', 'test-webhook-secret').update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
      return { rawBody, signatureHeader: `t=${timestamp},te=${signature}`, environment: 'test' };
    }
    const event = { data: { id: 'evt_ts', attributes: { type: 'checkout_session.payment.paid', livemode: false,
      data: { id: 'cs_unknown', attributes: { payments: [] } } } } };
    const now = Date.parse('2026-12-10T00:00:00Z');

    it('rejects a correctly signed delivery whose timestamp is outside the tolerance window', async () => {
      const webhooks = new WebhooksService(new PaymentOwnerStore(''), undefined, undefined, undefined, undefined, () => now);
      const seconds = now / 1000;
      const window = DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
      await expect(webhooks.processWebhook(event, signedAt(event, seconds - window - 1)))
        .rejects.toMatchObject({ statusCode: 401, code: 'INVALID_SIGNATURE' });
      await expect(webhooks.processWebhook(event, signedAt(event, seconds + window + 1)))
        .rejects.toMatchObject({ statusCode: 401, code: 'INVALID_SIGNATURE' });
      await expect(webhooks.processWebhook(event, signedAt(event, seconds - window + 1))).resolves.toMatchObject({ event: 'ignored' });
    });

    it('accepts a delivery PayMongo retries hours after first signing it', async () => {
      const webhooks = new WebhooksService(new PaymentOwnerStore(''), undefined, undefined, undefined, undefined, () => now);
      await expect(webhooks.processWebhook(event, signedAt(event, now / 1000 - 4 * 60 * 60))).resolves.toMatchObject({ event: 'ignored' });
    });
  });

  describe('paid payment links', () => {
    const projectB = { ...owner, projectId: 'project-b', consumerServiceId: 'service-b' };

    const linkPaymentPaid = (eventId: string, reference: string, attributes: Record<string, unknown> = {}, type = 'payment.paid') => ({
      data: { id: eventId, type: 'event', attributes: { type, livemode: false, created_at: 1760000000,
        data: { id: 'pay_link_1', type: 'payment', attributes: { amount: 25000, currency: 'PHP', status: 'paid',
          origin: 'links', payment_intent_id: 'pi_paymongo_link', external_reference_number: reference,
          metadata: { pm_reference_number: reference }, ...attributes } } } } });

    async function ownersWithLinks() {
      const owners = new PaymentOwnerStore('');
      await owners.save({ ...owner, resourceType: 'payment_link', resourceId: 'pl_a', providerResourceId: 'link_a', referenceId: 'ORDER-A',
        providerReference: 'PMREF-A', snapshot: { paymentLinkId: 'pl_a', status: 'active' } });
      await owners.save({ ...projectB, resourceType: 'payment_link', resourceId: 'pl_b', providerResourceId: 'link_b', referenceId: 'PMREF-UNSAVED',
        providerReference: 'PMREF-B', snapshot: { paymentLinkId: 'pl_b', status: 'active' } });
      return owners;
    }

    it('marks paid only the link whose saved PayMongo reference matches the payment', async () => {
      const owners = await ownersWithLinks();
      const payload = linkPaymentPaid('evt_link_1', 'PMREF-A');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toEqual({ event: 'processed', data: { eventType: 'payment.paid', updated: 1 } });

      await expect(owners.assertOwned('payment_link', 'pl_a', owner))
        .resolves.toMatchObject({ status: 'paid', aggregateVersion: 2,
          snapshot: { status: 'paid', paymentId: (await payment(owners, 'pay_link_1', owner)).resourceId } });
      await expect(owners.assertOwned('payment_link', 'pl_b', projectB))
        .resolves.toMatchObject({ status: 'active', aggregateVersion: 1 });
    });

    it('ignores a reference that matches no saved link, even when another project uses it as a referenceId', async () => {
      const owners = await ownersWithLinks();
      const payload = linkPaymentPaid('evt_link_2', 'PMREF-UNSAVED');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'ignored' });

      await expect(owners.assertOwned('payment_link', 'pl_b', projectB))
        .resolves.toMatchObject({ status: 'active', aggregateVersion: 1, snapshot: { status: 'active' } });
    });

    it('treats a replayed paid event as a duplicate that changes nothing', async () => {
      const owners = await ownersWithLinks();
      const webhooks = new WebhooksService(owners);
      const payload = linkPaymentPaid('evt_link_3', 'PMREF-A');
      await webhooks.processWebhook(payload, signed(payload));
      const afterFirst = await owners.assertOwned('payment_link', 'pl_a', owner);

      await expect(webhooks.processWebhook(payload, signed(payload)))
        .resolves.toEqual({ event: 'duplicate', data: { eventType: 'payment.paid', updated: 0 } });
      await expect(owners.assertOwned('payment_link', 'pl_a', owner)).resolves.toEqual(afterFirst);
    });

    it('routes a link payment past the intent lookup, because its payment intent belongs to PayMongo', async () => {
      const owners = await ownersWithLinks();
      await owners.save({ ...owner, resourceType: 'intent', resourceId: 'pi_paymongo_link', providerResourceId: 'pi_paymongo_link', snapshot: {} });
      const payload = linkPaymentPaid('evt_link_4', 'PMREF-A');
      await new WebhooksService(owners).processWebhook(payload, signed(payload));

      await expect(owners.assertOwned('payment_link', 'pl_a', owner)).resolves.toMatchObject({ status: 'paid' });
      await expect(owners.assertOwned('intent', 'pi_paymongo_link', owner)).resolves.toMatchObject({ aggregateVersion: 1 });
    });

    it('reads metadata.pm_reference_number when a link.payment.paid payment has no external reference', async () => {
      const owners = await ownersWithLinks();
      const payload = linkPaymentPaid('evt_link_5', 'PMREF-A', { external_reference_number: null }, 'link.payment.paid');
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'processed', data: { updated: 1 } });
      await expect(owners.assertOwned('payment_link', 'pl_a', owner))
        .resolves.toMatchObject({ snapshot: { status: 'paid', paymentId: (await payment(owners, 'pay_link_1', owner)).resourceId } });
    });

    it('matches a link.payment.paid link object by its PayMongo link ID', async () => {
      const owners = await ownersWithLinks();
      const payload = { data: { id: 'evt_link_6', type: 'event', attributes: { type: 'link.payment.paid', livemode: false,
        data: { id: 'link_a', type: 'link', attributes: { status: 'active', reference_number: 'PMREF-UNSAVED',
          payments: [{ data: { id: 'pay_link_6', type: 'payment', attributes: { status: 'paid' } } }] } } } } };
      await expect(new WebhooksService(owners).processWebhook(payload, signed(payload)))
        .resolves.toMatchObject({ event: 'processed', data: { updated: 1 } });

      await expect(owners.assertOwned('payment_link', 'pl_a', owner))
        .resolves.toMatchObject({ snapshot: { status: 'paid', paymentId: (await payment(owners, 'pay_link_6', owner)).resourceId } });
      await expect(owners.assertOwned('payment_link', 'pl_b', projectB)).resolves.toMatchObject({ status: 'active' });
    });
  });
});
