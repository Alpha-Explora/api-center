import { createHmac } from "node:crypto";
import { AuditEventsService } from "../../../../apps/gateway/src/domains/compliance/audit/audit-events.service";
import {
  assertFreshSignatureTimestamp,
  PAYMONGO_SIGNATURE_TOLERANCE_SECONDS,
  PaymentWebhookController,
} from "../../../../apps/gateway/src/domains/gateway-proxy/shared-services/payment-webhook.controller";
import { ConfigService } from "../../../../apps/gateway/src/config/config.service";
import { SharedServiceRoutingService } from "../../../../apps/gateway/src/domains/gateway-proxy/shared-services/shared-service-routing.service";
import {
  ServiceUnavailableError,
  UnauthorizedError,
} from "../../../../apps/gateway/src/shared/errors";

jest.mock("../../../../apps/gateway/src/shared/proxy/cloud-run-auth", () => ({
  getCloudRunAuthorizationHeader: jest.fn(async (upstream: string) =>
    upstream.includes(".run.app")
      ? "Bearer webhook-cloud-run-token"
      : undefined,
  ),
}));

describe("PaymentWebhookController", () => {
  const mockConfig = {
    paymentWebhooks: {
      paymongoTestSecret: "test-key",
      paymongoLiveSecret: "live-key",
    },
  } as unknown as ConfigService;
  const mockRouting = {
    resolve: jest.fn(),
  } as unknown as SharedServiceRoutingService;

  let controller: PaymentWebhookController;
  let fetchMock: jest.Mock;
  let auditEvents: { record: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.paymentWebhooks.paymongoTestSecret = "test-key";
    mockConfig.paymentWebhooks.paymongoLiveSecret = "live-key";
    (mockRouting.resolve as jest.Mock).mockImplementation(
      (_serviceId: string, environment: string) => ({
        sharedServiceId: "payment",
        environment,
        targetUrl: `http://payment-${environment}:4010`,
      }),
    );
    auditEvents = { record: jest.fn().mockResolvedValue(undefined) };
    controller = new PaymentWebhookController(
      mockConfig,
      auditEvents as unknown as AuditEventsService,
      mockRouting,
    );
    fetchMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {
        get: jest.fn().mockReturnValue("application/json"),
      },
      text: jest.fn().mockResolvedValue(
        JSON.stringify({
          received: true,
          event: "checkout_session.payment.paid",
          environment: "test",
          data: { paymentId: "pay_123" },
        }),
      ),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("forwards PayMongo test webhooks to the test payment runtime with environment evidence", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_123"}}');
    const timestamp = nowSeconds();
    const signature = signPayMongoPayload(timestamp, rawBody, "test-key");

    const result = await controller.forwardPayMongoWebhook("test", {
      rawBody,
      body: { data: { id: "evt_123" } },
      headers: {
        "content-type": "application/json",
        "paymongo-signature": `t=${timestamp},te=${signature},li=`,
      },
    } as any);

    expect(mockRouting.resolve).toHaveBeenCalledWith("payment", "test");
    expect(auditEvents.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "shared_service.webhook.received",
        sharedServiceId: "payment",
        payload: expect.objectContaining({
          environment: "test",
          providerEventKey: {
            environment: "test",
            provider: "paymongo",
            providerEventId: "evt_123",
          },
          route: "/webhooks/test",
          upstream: "http://payment-test:4010/webhooks",
        }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://payment-test:4010/webhooks",
      expect.objectContaining({
        method: "POST",
        body: rawBody,
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "Paymongo-Signature": `t=${timestamp},te=${signature},li=`,
          "X-APICenter-Environment": "test",
        }),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        received: true,
        event: "checkout_session.payment.paid",
      }),
    );
  });

  it("forwards PayMongo live webhooks with the live secret and live signature field", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_live"}}');
    const timestamp = nowSeconds();
    const signature = signPayMongoPayload(timestamp, rawBody, "live-key");

    await controller.forwardPayMongoWebhook("live", {
      rawBody,
      body: { data: { id: "evt_live" } },
      headers: {
        "content-type": "application/json",
        "paymongo-signature": `t=${timestamp},te=wrong,li=${signature}`,
      },
    } as any);

    expect(mockRouting.resolve).toHaveBeenCalledWith("payment", "live");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://payment-live:4010/webhooks",
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-APICenter-Environment": "live",
          "Paymongo-Signature": `t=${timestamp},te=wrong,li=${signature}`,
        }),
      }),
    );
  });

  it("audits a child delivery only after the runtime accepts its signature", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_child"}}');
    const req = { rawBody, body: { data: { id: "evt_child" } },
      headers: { "paymongo-signature": `t=${nowSeconds()},te=fixture` } } as any;
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await controller.forwardChildWebhook("test", "org_child", req);
    expect(auditEvents.record).not.toHaveBeenCalled();

    fetchMock.mockImplementationOnce(async () => {
      expect(auditEvents.record).not.toHaveBeenCalled();
      return new Response(null, { status: 204 });
    });
    await controller.forwardChildWebhook("test", "org_child", req);
    expect(auditEvents.record).toHaveBeenCalledWith(expect.objectContaining({
      type: "shared_service.webhook.received",
      payload: expect.objectContaining({ merchantAccountId: "org_child", verifiedBy: "payments-runtime",
        providerEventKey: { environment: "test", provider: "paymongo", providerEventId: "evt_child" } }),
    }));
  });

  it("adds Cloud Run IAM Authorization when forwarding to private payment Cloud Run", async () => {
    (mockRouting.resolve as jest.Mock).mockReturnValue({
      sharedServiceId: "payment",
      environment: "live",
      targetUrl: "https://payment-live-abc.a.run.app",
    });
    const rawBody = Buffer.from('{"data":{"id":"evt_live"}}');
    const timestamp = nowSeconds();
    const signature = signPayMongoPayload(timestamp, rawBody, "live-key");

    await controller.forwardPayMongoWebhook("live", {
      rawBody,
      body: { data: { id: "evt_live" } },
      headers: {
        "content-type": "application/json",
        "paymongo-signature": `t=${timestamp},te=wrong,li=${signature}`,
      },
    } as any);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://payment-live-abc.a.run.app/webhooks",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer webhook-cloud-run-token",
          "X-APICenter-Environment": "live",
        }),
      }),
    );
  });

  it("rejects mismatched live signatures on the test webhook route before forwarding", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_123"}}');
    const timestamp = nowSeconds();
    const liveSignature = signPayMongoPayload(timestamp, rawBody, "live-key");

    await expect(
      controller.forwardPayMongoWebhook("test", {
        rawBody,
        body: { data: { id: "evt_123" } },
        headers: {
          "paymongo-signature": `t=${timestamp},te=wrong,li=${liveSignature}`,
        },
      } as any),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auditEvents.record).not.toHaveBeenCalled();
  });

  it("rejects before forwarding when the matching environment secret is not configured", async () => {
    mockConfig.paymentWebhooks.paymongoLiveSecret = "";
    const rawBody = Buffer.from("{}");

    await expect(
      controller.forwardPayMongoWebhook("live", {
        rawBody,
        body: {},
        headers: {
          "paymongo-signature": `t=${nowSeconds()},li=signature`,
        },
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auditEvents.record).not.toHaveBeenCalled();
  });

  it("rejects a correctly signed delivery whose timestamp is outside the replay window", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_old"}}');
    const timestamp = nowSeconds(-(PAYMONGO_SIGNATURE_TOLERANCE_SECONDS + 60));
    const signature = signPayMongoPayload(timestamp, rawBody, "test-key");
    const request = { rawBody, body: { data: { id: "evt_old" } }, headers: { "paymongo-signature": `t=${timestamp},te=${signature}` } } as any;

    await expect(controller.forwardPayMongoWebhook("test", request)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auditEvents.record).not.toHaveBeenCalled();
  });

  it("rejects a stale child-account delivery before forwarding it", async () => {
    const request = { rawBody: Buffer.from("{}"), body: {}, headers: { "paymongo-signature": `t=${nowSeconds(-(PAYMONGO_SIGNATURE_TOLERANCE_SECONDS + 3600))},te=fixture` } } as any;
    await expect(controller.forwardChildWebhook("test", "org_child", request)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts timestamps within the tolerance and refuses missing or malformed ones", () => {
    const now = 1_800_000_000_000;
    const seconds = now / 1000;
    const window = PAYMONGO_SIGNATURE_TOLERANCE_SECONDS;
    expect(() => assertFreshSignatureTimestamp(`t=${seconds + window - 10},te=x`, now)).not.toThrow();
    expect(() => assertFreshSignatureTimestamp(`t=${seconds - window + 10},te=x`, now)).not.toThrow();
    // A PayMongo retry signed hours earlier still goes through.
    expect(() => assertFreshSignatureTimestamp(`t=${seconds - 4 * 3600},te=x`, now)).not.toThrow();
    expect(() => assertFreshSignatureTimestamp(`t=${seconds + window + 1},te=x`, now)).toThrow(UnauthorizedError);
    expect(() => assertFreshSignatureTimestamp(`t=${seconds - window - 1},te=x`, now)).toThrow(UnauthorizedError);
    expect(() => assertFreshSignatureTimestamp("te=x", now)).toThrow(UnauthorizedError);
    expect(() => assertFreshSignatureTimestamp("t=soon,te=x", now)).toThrow(UnauthorizedError);
  });

  it("bounds the runtime call with a timeout and hides the network error from the provider", async () => {
    const rawBody = Buffer.from('{"data":{"id":"evt_t"}}');
    const timestamp = nowSeconds();
    const signature = signPayMongoPayload(timestamp, rawBody, "test-key");
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.8.0.4:8080"));

    const forwarded = controller.forwardPayMongoWebhook("test", { rawBody, body: { data: { id: "evt_t" } },
      headers: { "paymongo-signature": `t=${timestamp},te=${signature}` } } as any);
    await expect(forwarded).rejects.toThrow("Payment webhook upstream unavailable");
    await expect(forwarded).rejects.not.toThrow(/10\.8\.0\.4/);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

function nowSeconds(offsetSeconds = 0): string {
  return String(Math.floor(Date.now() / 1000) + offsetSeconds);
}

function signPayMongoPayload(
  timestamp: string,
  rawBody: Buffer,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");
}
