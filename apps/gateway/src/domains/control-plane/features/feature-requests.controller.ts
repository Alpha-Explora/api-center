import { Body, Controller, Get, Param, Post, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { AppError } from "@shared/errors";
import { ConsoleAccessService } from "../console-access.service";
import { ConsoleActorGuard, type ConsoleRequest } from "../console-actor.guard";
import { canPerform, requireOperatorPerson } from "../console-access.policy";
import { actorOf, organizationIdSchema, parse } from "../console-request";
import { PaymentsRuntimeClient } from "../payments-runtime.client";
import { FeatureAppliers } from "./feature-appliers";
import { FEATURE_CATALOG, FEATURE_KEYS, featureKeySchema } from "./feature-catalog";
import { featureReason, FeatureRequestService } from "./feature-request.service";

import { pilotInput, pilotApproval } from "./feature-catalog";

const ENV = "organizations/:organizationId/projects/:projectId/environments/:environment";
const scopeSchema = z.object({ organizationId: organizationIdSchema,
  projectId: z.string().regex(/^prj_[a-z0-9]{24}$/), environment: z.enum(["test", "live"]) })
  .transform(({ organizationId, projectId, environment }) => ({ organizationId, projectId, environmentKind: environment }));
const requestId = z.string().regex(/^frq_[a-z0-9]{24}$/);
const createInput = z.strictObject({ feature: featureKeySchema, change: z.record(z.string(), z.unknown()), reason: featureReason });
const decisionInput = z.discriminatedUnion("approve", [
  z.strictObject({ approve: z.literal(true), destinationVerified: z.literal(true).optional() }),
  z.strictObject({ approve: z.literal(false), note: featureReason }),
]);
const pauseSchema = z.object({ data: z.array(z.object({ feature: z.string(), paused: z.boolean() })) });
const PAUSES = {
  "payouts.sending": "payouts_sending", "payouts.payee_wallets": "payee_wallets", "payouts.merchant_account": "merchant_account",
} as const;

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class FeatureRequestsController {
  constructor(private readonly access: ConsoleAccessService, private readonly requests: FeatureRequestService,
    private readonly appliers: FeatureAppliers, private readonly payments: PaymentsRuntimeClient) {}

  @Get(`${ENV}/features`)
  async list(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const scope = parse(scopeSchema, params, "scope");
    await this.access.require(actorOf(req), scope.organizationId, "environment.read", scope);
    const [requests, pauseResult] = await Promise.all([this.requests.listForEnvironment(scope),
      this.payments.call(scope, "payments:payouts:read", "GET", "/admin/payouts/feature-pauses").catch(() => null)]);
    const pauses = pauseSchema.safeParse(pauseResult);
    return { success: true, data: FEATURE_KEYS.map((key) => {
      const definition = FEATURE_CATALOG[key];
      const pause = key in PAUSES && pauses.success
        ? pauses.data.data.find((row) => row.feature === PAUSES[key as keyof typeof PAUSES]) : undefined;
      return {
        key, title: definition.title, description: definition.description, release: definition.release[scope.environmentKind],
        offered: definition.environments.includes(scope.environmentKind), paused: pause?.paused ?? false,
        requestable: definition.release[scope.environmentKind] !== "coming_soon" && definition.requestsIn.includes(scope.environmentKind),
        pending: requests.find((row) => row.feature === key && row.status === "pending") ?? null,
        last: requests.find((row) => row.feature === key && row.status !== "pending") ?? null,
      };
    }) };
  }

  @Post(`${ENV}/feature-requests`)
  async create(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const scope = parse(scopeSchema, params, "scope");
    const input = parse(createInput, body, "body");
    const actor = actorOf(req);
    if (actor.kind !== "member") throw new AppError("Sign in to request feature access", 403, "PERSON_REQUIRED");
    const action = input.feature === "payouts.sending" && scope.environmentKind === "live"
      ? "project.finance"
      : input.feature === "plan.upgrade" || input.feature === "payouts.sending" ? "project.manage" : "environment.write";
    await this.access.require(actor, scope.organizationId, action, scope);
    if (input.feature === "payouts.sending" && scope.environmentKind === "live") {
      const pilot = parse(pilotInput,input.change,"pilot");
      if (pilot.withdrawalId && pilot.holdException) throw new AppError("Withdrawal holds cannot be waived",409,"INVALID_PILOT");
      const result = await this.payments.call(scope,"payments:payouts:read","GET","/admin/payments/pilot/"+pilot.payeeId);
      const { testingMax, verifiedBy, weeklyRequest, ...destination } = (result as { data: {
        weeklyRequest?:string|null; testingMax?: number | null; verifiedBy?: string; fingerprint: string; last4: string;
      } }).data;
      if (pilot.holdException && (!testingMax || pilot.gross > testingMax || !verifiedBy ||
          verifiedBy.trim().toLowerCase() === actor.email.trim().toLowerCase())) {
        throw new AppError("Check the testing window, amount and independent destination verification", 409, "TESTING_UNAVAILABLE");
      }
      input.change = parse(pilotApproval, { ...pilot, ...destination, ...(weeklyRequest && weeklyRequest===pilot.withdrawalId && !pilot.projectWithdrawal ? {sponsored:true} : {}) }, "verified payee");
    }
    return { success: true, data: await this.requests.create(scope, input, actor.email) };
  }

  @Post(`${ENV}/feature-requests/:requestId/cancel`)
  async cancel(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const scope = parse(scopeSchema, params, "scope");
    const actor = actorOf(req);
    if (actor.kind !== "member") throw new AppError("Sign in to cancel a feature request", 403, "PERSON_REQUIRED");
    const live = scope.environmentKind === "live";
    const access = await this.access.require(actor, scope.organizationId, live ? "project.finance" : "environment.write", scope);
    const admin = canPerform(actor, access, "project.manage", scope);
    return { success: true, data: await this.requests.cancel(scope, parse(requestId, params.requestId, "requestId"),
      actor.email, admin, live && !admin ? "payouts.sending" : undefined) };
  }

  @Post("feature-requests/:requestId/decision")
  async decide(@Param("requestId") rawId: string, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const decider = requireOperatorPerson(actorOf(req));
    const id = parse(requestId, rawId, "requestId");
    const decision = parse(decisionInput, body, "body");
    const { token, request } = await this.requests.claim(id, decider, decision.approve);
    let change: Record<string, unknown> = {};
    try {
      if (!decision.approve && request.feature==="payouts.sending" && request.environmentKind==="live" && request.change.withdrawalId) {
        const scope={organizationId:request.organizationId,projectId:request.projectId,environmentKind:request.environmentKind};
        await this.payments.call(scope,"payments:payouts:write","POST","/admin/payments/pilot",
          {...pilotApproval.parse(request.change),request:id,requester:request.requestedBy,actor:decider,reject:true});
      }
      if (decision.approve) {
        if (request.feature === "payouts.sending" && request.change.holdException && !decision.destinationVerified) {
          throw new AppError("Independently verify the destination before approving", 400, "VERIFICATION_REQUIRED");
        }
        const scope = { organizationId: request.organizationId, projectId: request.projectId, environmentKind: request.environmentKind };
        change = request.feature === "payouts.sending"
          ? await this.appliers.approvePilot(scope,request.change,decider,request.requestedBy,id)
          : await this.appliers.apply(scope, request.feature, request.change, decider);
      }
    } catch (error) {
      await this.requests.release(id, token);
      throw error;
    }
    const status = decision.approve ? "approved" : "rejected";
    const decided = await this.requests.finish(id, token, { status, decider, ...(decision.approve ? {} : { note: decision.note }) });
    await this.requests.record(status, decided, decider, change);
    return { success: true, data: decided };
  }
}
