import {
  All,
  Controller,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
  Req,
  Res,
} from "@nestjs/common";
import axios, { AxiosRequestConfig } from "axios";
import { randomUUID } from "node:crypto";
import { ApplicationAccessService } from "@domains/control-plane/application-access.service";
import { isControlPlaneBearer } from "@domains/control-plane/control-plane.types";
import { z } from "zod";
import { Request, Response } from "express";
import { getCloudRunAuthorizationHeader } from "@shared/proxy/cloud-run-auth";
import { paymentRuntimeToken, paymentRuntimeUrl } from "@shared/proxy/payment-runtime";
import { PaymentIdempotencyService } from "../../shared/payment-idempotency.service";
import { AuthenticatedRequest } from "../../../../types";
import type { PaymentPrincipal } from "../../shared/payment-access.types";
import {
  NEXT_CURSOR_HEADER,
  enabledPaymentMethods,
  nextCursor,
  pageQuery,
  paymentRequestBody,
  paymentResponseBody,
  resolvePaymentOperation,
} from "./payment-public-operation";
import { PaymentLimitsService } from "../payment-limits/payment-limits.service";
import { PaymentReturnLinks } from "../payment-return/payment-return-links";

const internalBaseUrl = paymentRuntimeUrl;
const internalToken = paymentRuntimeToken;

export const PROVIDER_CODE_SUNSET = "Mon, 01 Mar 2027 00:00:00 GMT";

export function usesDeprecatedProviderCode(body: unknown): boolean {
  const record: {
    error?: { details?: { deprecatedProviderCode?: unknown } };
    data?: { lastPaymentError?: { deprecatedProviderCode?: unknown }; destination?: { type?: unknown } };
  } = body && typeof body === "object" ? body : {};
  return typeof record.error?.details?.deprecatedProviderCode === "string"
    || typeof record.data?.lastPaymentError?.deprecatedProviderCode === "string"
    || record.data?.destination?.type === "provider_wallet";
}
@Controller("payments")
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly idempotency: PaymentIdempotencyService,
    private readonly paymentLimits: PaymentLimitsService,
    private readonly applications: ApplicationAccessService,
    private readonly returnLinks: PaymentReturnLinks,
  ) {}

  @All("*")
  async proxy(@Req() req: Request, @Res() res: Response): Promise<void> {
    const authReq = req as AuthenticatedRequest;
    const fullPath = new URL(req.originalUrl || req.path, "http://localhost")
      .pathname;
    const path =
      fullPath.replace(/^\/api\/v1\/payments/, "").replace(/^\/payments/, "") ||
      "/";
    const operation = resolvePaymentOperation(req.method, path);

    const authorization = req.headers.authorization;
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
    if (!bearer || !isControlPlaneBearer(bearer)) {
      res.status(HttpStatus.UNAUTHORIZED).json({
        success: false,
        error: { code: "UNAUTHORIZED", message: "An application key is required" },
      });
      return;
    }
    const call = await this.applications.authorizeAction({
      bearer,
      capability: "payments",
      action: operation.scope,
      method: req.method,
      requestId: authReq.correlationId || randomUUID(),
      ...(req.get("Idempotency-Key")?.trim() ? { idempotencyKey: req.get("Idempotency-Key")!.trim() } : {}),
    });
    const principal = {
      ownerTribeId: call.resourceOwner.groupId,
      projectId: call.resourceOwner.projectId,
      consumerServiceId: call.identity.applicationId,
      environment: call.identity.environmentKind,
    };
    authReq.caller = call.identity;
    res.locals.diagnosticAction = call.action;
    res.on("finish", () => {
      void this.applications.recordOutcome(call, res.statusCode);
    });

    const env = principal.environment;
    const token = internalToken(env);

    if (operation.resource === "capabilities") {
      res
        .status(200)
        .json({
          success: true,
          data: {
            currency: "PHP",
            paymentMethods: enabledPaymentMethods(env),
            resources: [
              "checkouts",
              "intents",
              "customers",
              "plans",
              "payment-links",
              "refunds",
              "subscriptions",
              "invoices",
              "records",
              "payees",
              "allocations",
              "payouts",
            ],
          },
        });
      return;
    }
    if (!token)
      throw new ServiceUnavailableException(
        "Payment runtime token is not configured",
      );
    const requestOrigin = `https://${req.get("host")}`;
    const runtimeBody = paymentRequestBody(operation.shape, req.body, {
      serviceId: principal.consumerServiceId,
      enabledMethods: enabledPaymentMethods(env),
      returnLink: (url) => this.returnLinks.forProvider(url, requestOrigin),
    });
    const runtimePath =
      req.method.toUpperCase() === "POST" && path === "/refunds"
        ? `/payments/${encodeURIComponent((runtimeBody as { paymentId: string }).paymentId)}/refunds`
        : operation.runtimePath;
    const upstreamUrl = `${internalBaseUrl(env)}${runtimePath}`;

    const idempotencyKey = req.get("Idempotency-Key")?.trim() || undefined;
    if (operation.resource === "payeeOnboarding") res.setHeader("Cache-Control", "no-store");
    const idempotencyInput = { principal, method: req.method, path, key: idempotencyKey, body: req.body };
    const replay = await this.idempotency.peekReplay(idempotencyInput);
    if (!replay) await this.enforceLimits(principal, req.method, runtimeBody);
    const lookup = replay ? { replay } : await this.idempotency.lookupOrValidate(idempotencyInput);

    if ("replay" in lookup) {
      if (lookup.replay.contentType) {
        res.setHeader("content-type", lookup.replay.contentType);
      }
      res.setHeader("x-idempotency-replayed", "true");
      if (lookup.replay.status < 400)
        this.recordResource(res, JSON.parse(lookup.replay.body));
      res.status(lookup.replay.status).send(lookup.replay.body);
      return;
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-apicenter-context": call.signedContext,
      "x-apicenter-environment": env,
      "x-apicenter-consumer-service-id": principal.consumerServiceId,
      "x-apicenter-owner-tribe-id": principal.ownerTribeId,
      "x-apicenter-project-id": principal.projectId,
    };
    headers.authorization = `Bearer ${token}`;
    let cloudRunAuthorization: string | undefined;
    try {
      cloudRunAuthorization = await getCloudRunAuthorizationHeader(upstreamUrl);
    } catch (error: unknown) {
      await this.preserveUnknownOutcome({ principal, method: req.method, path, key: idempotencyKey });
      this.logger.error(`Payment upstream authentication failed: ${error instanceof Error ? error.message : String(error)}`);
      res.status(HttpStatus.BAD_GATEWAY).json({
        success: false,
        error: {
          code: "PAYMENT_UPSTREAM_UNREACHABLE",
          message: "Payment upstream authentication unavailable",
        },
      });
      return;
    }
    if (cloudRunAuthorization) headers["x-serverless-authorization"] = cloudRunAuthorization;
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;

    const config: AxiosRequestConfig = {
      method: req.method,
      url: upstreamUrl,
      headers,
      params: operation.paged ? pageQuery(req.query) : req.query,
      data: runtimeBody,
      timeout: Number(process.env.APICENTER_PAYMENTS_TIMEOUT_MS || 15000),
      validateStatus: () => true,
      transformResponse: [(data) => data],
    };

    try {
      const response = await axios.request(config);
      let parsed: unknown;
      try {
        parsed =
          typeof response.data === "string" || Buffer.isBuffer(response.data)
            ? JSON.parse(
                Buffer.isBuffer(response.data)
                  ? response.data.toString("utf8")
                  : response.data,
              )
            : response.data;
      } catch {
        await this.preserveUnknownOutcome({ principal, method: req.method, path, key: idempotencyKey });
        this.logger.error(`Payment runtime returned HTTP ${response.status} with a non-JSON body for ${req.method} ${runtimePath}`);
        res.locals.requestDiagnostic = { code: "PAYMENT_UPSTREAM_INVALID_RESPONSE", stage: "runtime" };
        res.status(HttpStatus.BAD_GATEWAY).json({
          success: false,
          error: {
            code: "PAYMENT_UPSTREAM_INVALID_RESPONSE",
            message: `Payment runtime returned HTTP ${response.status} with a non-JSON body`,
          },
        });
        return;
      }
      const mapped = paymentResponseBody(operation.resource, parsed);
      if (response.status < 400) this.recordResource(res, mapped);
      if (response.status >= 400) {
        const diagnostic = z
          .object({
            error: z.object({
              code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
            }),
          })
          .safeParse(mapped);
        res.locals.requestDiagnostic = {
          code: diagnostic.success
            ? diagnostic.data.error.code
            : "PAYMENT_RUNTIME_ERROR",
          stage:
            diagnostic.success &&
            /^(PROVIDER_|PAYMENT_DECLINED$|PAYMENT_REQUEST_INVALID$|INVALID_PROVIDER_RESPONSE$)/.test(diagnostic.data.error.code)
              ? "provider"
              : "runtime",
        };
      }
      const body = JSON.stringify(mapped);
      const contentType = "application/json";

      if (
        idempotencyKey &&
        req.method.toUpperCase() !== "GET" &&
        response.status < 500
      ) {
        await this.idempotency.store({
          principal,
          method: req.method,
          path,
          key: idempotencyKey,
          body: req.body,
          response: {
            status: response.status,
            contentType,
            body: operation.resource === "payeeOnboarding"
              ? JSON.stringify(paymentResponseBody(operation.resource, parsed, false))
              : body,
          },
        });
      } else if (response.status >= 500) {
        await this.preserveUnknownOutcome({
          principal,
          method: req.method,
          path,
          key: idempotencyKey,
        });
      }

      res.setHeader("content-type", contentType);
      const cursor = operation.paged ? nextCursor(response.headers[NEXT_CURSOR_HEADER.toLowerCase()]) : undefined;
      if (cursor) res.setHeader(NEXT_CURSOR_HEADER, cursor);
      if (usesDeprecatedProviderCode(mapped)) {
        res.setHeader("Deprecation", "true");
        res.setHeader("Sunset", PROVIDER_CODE_SUNSET);
      }
      res.status(response.status).send(body);
    } catch (error: unknown) {
      await this.preserveUnknownOutcome({
        principal,
        method: req.method,
        path,
        key: idempotencyKey,
      });
      this.logger.error(`Payment upstream request failed: ${error instanceof Error ? error.message : String(error)}`);
      res.locals.requestDiagnostic = {
        code: "PAYMENT_UPSTREAM_UNREACHABLE",
        stage: "runtime",
      };
      res.status(HttpStatus.BAD_GATEWAY).json({
        success: false,
        error: {
          code: "PAYMENT_UPSTREAM_UNREACHABLE",
          message: "Payment upstream unreachable",
        },
      });
    }
  }

  private async enforceLimits(principal: PaymentPrincipal, method: string, runtimeBody: unknown): Promise<void> {
    const amountValue = runtimeBody && typeof runtimeBody === "object" ? (runtimeBody as Record<string, unknown>).amount : undefined;
    await this.paymentLimits.enforce({
      ownerTribeId: principal.ownerTribeId,
      projectId: principal.projectId,
      environment: principal.environment,
      method,
      ...(typeof amountValue === "number" ? { amountMinor: amountValue } : {}),
    });
  }

  private recordResource(response: Response, body: unknown): void {
    const parsed = z
      .object({
        success: z.literal(true),
        data: z.record(z.string(), z.unknown()),
      })
      .safeParse(body);
    if (!parsed.success) return;
    for (const field of [
      "checkoutId",
      "paymentIntentId",
      "subscriptionId",
      "invoiceId",
      "refundId",
      "paymentLinkId",
      "customerId",
      "planId",
      "payoutId",
      "allocationId",
      "payeeId",
    ]) {
      const value = parsed.data.data[field];
      if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
        response.locals.paymentResourceId = value;
        return;
      }
    }
  }

  private async preserveUnknownOutcome(input: {
    principal: PaymentPrincipal;
    method: string;
    path: string;
    key?: string;
  }): Promise<void> {
    try {
      await this.idempotency.markUnknown(input);
    } catch {
      this.logger.error(
        "Unable to update the payment idempotency outcome marker",
      );
    }
  }
}
