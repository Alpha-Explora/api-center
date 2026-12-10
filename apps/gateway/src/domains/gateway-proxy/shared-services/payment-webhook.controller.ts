import {
  Controller,
  HttpCode,
  Param,
  Post,
  RawBodyRequest,
  Req,
  Res,
} from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response } from "express";
import { AuditEventsService } from "@audit/audit-events.service";
import { ConfigService } from "@config/config.service";
import {
  BadGatewayError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "@shared/errors";
import {
  ApicenterRuntimeEnvironment,
  isApicenterRuntimeEnvironment,
} from "../../../types";
import { getCloudRunAuthorizationHeader } from "@shared/proxy/cloud-run-auth";
import { SharedServiceRoutingService } from "./shared-service-routing.service";

/**
 * How far a PayMongo signature timestamp may be from now before the delivery counts as a replay.
 * PayMongo retries for hours and the dashboard resends events for two weeks, and its docs do not say
 * whether a retry is re-signed, so the window covers that span. The payments runtime's permanent
 * event-id receipts stop replays inside it.
 */
export const PAYMONGO_SIGNATURE_TOLERANCE_SECONDS = 15 * 24 * 60 * 60;
/** How long the payments runtime has to answer a forwarded webhook. */
export const PAYMENT_WEBHOOK_FORWARD_TIMEOUT_MS = 10_000;

@Controller("shared/payment/webhooks")
export class PaymentWebhookController {
  constructor(
    private readonly config: ConfigService,
    private readonly auditEvents: AuditEventsService,
    private readonly sharedServiceRouting: SharedServiceRoutingService,
  ) {}

  @Post(":environment")
  @HttpCode(200)
  async forwardPayMongoWebhook(
    @Param("environment") environment: string,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res?: Response,
  ) {
    return this.forwardWebhook(environment, req, res);
  }

  @Post(":environment/accounts/:accountId")
  @HttpCode(200)
  async forwardChildWebhook(
    @Param("environment") environment: string,
    @Param("accountId") accountId: string,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (!/^org_[A-Za-z0-9]+$/.test(accountId)) throw new NotFoundError("Invalid payment webhook account");
    return this.forwardWebhook(environment, req, res, accountId);
  }

  private async forwardWebhook(environment: string, req: RawBodyRequest<Request>, res?: Response, accountId?: string) {
    const targetEnvironment = resolveWebhookEnvironment(environment);
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const signatureHeader = getHeader(req, "paymongo-signature");
    if (!accountId) {
      assertValidPayMongoSignature(
        rawBody, signatureHeader, resolvePayMongoWebhookSecret(this.config, targetEnvironment), targetEnvironment,
      );
    } else if (!signatureHeader) {
      throw new UnauthorizedError("Invalid PayMongo webhook signature");
    }
    // A captured delivery must not be replayable later. The timestamp is signed, so for a child
    // account the payments runtime's signature check binds the value read here.
    assertFreshSignatureTimestamp(signatureHeader);

    const upstream = this.resolvePaymentWebhookUpstream(targetEnvironment);
    const providerEventId = resolveProviderEventId(req.body, rawBody);
    const providerEventKey = {
      environment: targetEnvironment,
      provider: "paymongo",
      providerEventId,
    };

    const recordReceipt = () => this.auditEvents.record({
      type: "shared_service.webhook.received",
      actionFamily: "shared_service",
      sharedServiceId: "payment",
      severity: "info",
      message:
        "PayMongo webhook accepted for payment shared service forwarding",
      payload: {
        environment: targetEnvironment,
        provider: "paymongo",
        providerEventKey,
        route: accountId ? `/webhooks/${targetEnvironment}/accounts/${accountId}` : `/webhooks/${targetEnvironment}`,
        ...(accountId ? { merchantAccountId: accountId, verifiedBy: "payments-runtime" } : {}),
        upstream,
        contentType: getHeader(req, "content-type") || "application/json",
        rawBodyBytes: rawBody.length,
        signaturePresent: Boolean(signatureHeader),
      },
    });
    if (!accountId) await recordReceipt();

    const cloudRunAuthorization =
      await getCloudRunAuthorizationHeader(upstream);
    const headers: Record<string, string> = {
      "Content-Type": getHeader(req, "content-type") || "application/json",
      "Paymongo-Signature": signatureHeader,
      "X-APICenter-Environment": targetEnvironment,
    };
    // The payments runtime holds the child secrets and verifies this signed body against this account.
    if (accountId) headers["X-APICenter-Webhook-Account"] = accountId;
    if (cloudRunAuthorization) {
      headers.Authorization = cloudRunAuthorization;
    }
    const internalToken = targetEnvironment === "live"
      ? process.env.APICENTER_PAYMENTS_INTERNAL_TOKEN_LIVE
      : process.env.APICENTER_PAYMENTS_INTERNAL_TOKEN_TEST;
    if (internalToken || process.env.APICENTER_PAYMENTS_INTERNAL_TOKEN) {
      headers["X-APICenter-Internal-Token"] = internalToken || process.env.APICENTER_PAYMENTS_INTERNAL_TOKEN!;
    }

    const response = await fetch(upstream, {
      method: "POST",
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(PAYMENT_WEBHOOK_FORWARD_TIMEOUT_MS),
    }).catch(() => {
      // The cause can name internal hosts; the provider only needs to know to retry.
      throw new BadGatewayError("Payment webhook upstream unavailable");
    });

    const text = await response.text();
    res?.status(response.status);
    if (accountId && response.ok) await recordReceipt();

    if (!text) {
      return {};
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }

    return text;
  }

  private resolvePaymentWebhookUpstream(
    environment: ApicenterRuntimeEnvironment,
  ): string {
    const configuredTarget = environment === "live"
      ? process.env.SHARED_SERVICE_ROUTE_PAYMENT_LIVE || process.env.APICENTER_PAYMENTS_URL
      : process.env.SHARED_SERVICE_ROUTE_PAYMENT_TEST || process.env.APICENTER_PAYMENTS_URL;
    if (configuredTarget) {
      return `${configuredTarget.replace(/\/+$/, "")}/webhooks`;
    }

    const targetUrl = this.sharedServiceRouting.resolve(
      "payment",
      environment,
    ).targetUrl;
    if (!targetUrl) {
      throw new NotFoundError("Payment runtime is not configured");
    }

    return `${targetUrl.replace(/\/+$/, "")}/webhooks`;
  }
}

function resolveWebhookEnvironment(
  environment: string,
): ApicenterRuntimeEnvironment {
  if (!isApicenterRuntimeEnvironment(environment)) {
    throw new NotFoundError("Payment webhook environment must be test or live");
  }

  return environment;
}

function resolvePayMongoWebhookSecret(
  config: ConfigService,
  environment: ApicenterRuntimeEnvironment,
): string {
  return environment === "live"
    ? config.paymentWebhooks.paymongoLiveSecret
    : config.paymentWebhooks.paymongoTestSecret;
}

function getHeader(req: Request, name: string): string {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value.join(",");
  }

  return value ?? "";
}

function assertValidPayMongoSignature(
  rawBody: Buffer,
  signatureHeader: string,
  secret: string,
  environment: ApicenterRuntimeEnvironment,
): void {
  if (!secret) {
    const expectedKey =
      environment === "live"
        ? "PAYMONGO_LIVE_WEBHOOK_SECRET"
        : "PAYMONGO_TEST_WEBHOOK_SECRET";
    throw new ServiceUnavailableError(`${expectedKey} is not configured`);
  }

  const values = parsePayMongoSignature(signatureHeader);
  const timestamp = values.get("t")?.[0];
  const signatureField = environment === "live" ? "li" : "te";
  const signatures = values.get(signatureField)?.filter(Boolean) ?? [];

  if (!timestamp || signatures.length === 0) {
    throw new UnauthorizedError("Invalid PayMongo webhook signature");
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");

  if (
    !signatures.some((signature) => timingSafeHexEqual(signature, expected))
  ) {
    throw new UnauthorizedError("Invalid PayMongo webhook signature");
  }
}

/** Rejects a signature header without a timestamp, or one more than the tolerance away from now. */
export function assertFreshSignatureTimestamp(signatureHeader: string, nowMs = Date.now()): void {
  const raw = parsePayMongoSignature(signatureHeader).get("t")?.[0];
  const timestamp = raw && /^\d{1,12}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(timestamp) || Math.abs(nowMs / 1000 - timestamp) > PAYMONGO_SIGNATURE_TOLERANCE_SECONDS) {
    throw new UnauthorizedError("Invalid PayMongo webhook signature");
  }
}

function resolveProviderEventId(body: unknown, rawBody: Buffer): string {
  const providerEventId = (body as { data?: { id?: unknown } } | undefined)
    ?.data?.id;
  if (typeof providerEventId === "string" && providerEventId.trim()) {
    return providerEventId;
  }

  return createHmac("sha256", "apicenter-payment-webhook-event")
    .update(rawBody)
    .digest("hex");
}

function parsePayMongoSignature(header: string): Map<string, string[]> {
  const parsed = new Map<string, string[]>();

  for (const part of header.split(",")) {
    const [key, ...valueParts] = part.split("=");
    const name = key?.trim();
    const value = valueParts.join("=").trim();
    if (!name || !value) continue;

    const values = parsed.get(name) ?? [];
    values.push(value);
    parsed.set(name, values);
  }

  return parsed;
}

function timingSafeHexEqual(candidate: string, expected: string): boolean {
  const candidateBuffer = Buffer.from(candidate, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");

  if (candidateBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(candidateBuffer, expectedBuffer);
}
