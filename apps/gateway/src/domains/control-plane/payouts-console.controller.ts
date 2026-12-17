import { Body, Controller, Get, Header, Optional, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { enabledPaymentMethods } from "@shared/proxy/payment-methods";
import { AuditEventsService } from "@audit/audit-events.service";
import { ForbiddenError, ValidationError } from "@shared/errors";
import { ConsoleAccessService } from "./console-access.service";
import { ConsoleActorGuard, type ConsoleRequest } from "./console-actor.guard";
import { hasPlatformAccess, requireOperatorPerson, type ConsoleAction } from "./console-access.policy";
import { ConsoleRuntimeContextService } from "./console-runtime-context.service";
import { PaymentsRuntimeClient, type RuntimeFetch } from "./payments-runtime.client";
import { actorOf, parse } from "./console-request";
import { FeatureGatedChange } from "./features/feature-gated-change";

const target = z.object({
  organizationId: z.string().uuid(),
  projectId: z.string().min(1).max(200),
  environment: z.enum(["test", "live"]),
});
const payeeId = z.string().regex(/^pye_[A-Za-z0-9]+$/);
const payoutId = z.string().regex(/^po_[A-Za-z0-9]+$/);
const pageQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  payeeId: payeeId.optional(),
  status: z.enum(["draft", "submitting", "pending", "unknown", "paid", "failed", "needs_review"]).optional(),
});

type Route = { action: ConsoleAction; scope: "payments:payouts:read" | "payments:payouts:write"; platformOnly: boolean };
const READ: Route = { action: "environment.read", scope: "payments:payouts:read", platformOnly: false };
const OPERATE: Route = { action: "environment.write", scope: "payments:payouts:write", platformOnly: true };
const WRITE: Route = { ...OPERATE, platformOnly: false };
const LINKED = "/admin/payouts/linked-account";
const PROJECT_FEATURE = z.enum(["payouts_sending", "payee_wallets"]);
const PROJECT_FEATURE_KEYS = { payouts_sending: "payouts.sending", payee_wallets: "payouts.payee_wallets" } as const;

export function maskPayee(payee: unknown): unknown {
  if (!payee || typeof payee !== "object") return payee;
  const raw = payee as Record<string, unknown>;
  const destination = raw.destination as Record<string, unknown> | null | undefined;
  if (!destination || typeof destination !== "object") return raw;
  const { accountNumber, ...rest } = destination;
  return { ...raw, destination: { ...rest, accountNumberLast4: String(accountNumber ?? "").slice(-4) } };
}

@Controller("admin/control-plane/organizations/:organizationId/projects/:projectId/environments/:environment/payouts")
@UseGuards(ConsoleActorGuard)
export class PayoutsConsoleController {
  private readonly runtime: PaymentsRuntimeClient;
  private readonly gated: FeatureGatedChange;

  constructor(private readonly access: ConsoleAccessService, contexts: ConsoleRuntimeContextService,
    private readonly audit: AuditEventsService, @Optional() runtime?: PaymentsRuntimeClient,
    @Optional() gated?: FeatureGatedChange) {
    this.runtime = runtime ?? new PaymentsRuntimeClient(contexts);
    this.gated = gated ?? new FeatureGatedChange();
  }

  useFetch(fetchImpl: RuntimeFetch): void {
    this.runtime.useFetch(fetchImpl);
  }

  @Get("finance")
  @Header("Cache-Control", "private, no-store")
  async finance(@Param() params: Record<string,string>, @Query() query: unknown, @Req() req: ConsoleRequest) {
    const { operator } = parse(z.strictObject({ operator: z.literal("1").optional() }), query, "finance");
    const scope = await this.authorize(params, req, { ...READ, action: "project.finance" });
    if (operator) requireOperatorPerson(actorOf(req));
    return this.runtime.call(scope, READ.scope, "GET", "/admin/payments/finance" + (operator ? "?operator=1" : ""));
  }

  @Post("earnings/withdrawals")
  async requestEarnings(@Param() params: Record<string,string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const scope = await this.authorize(params, req, { ...WRITE, action: "project.finance" });
    const actor = actorOf(req);
    if (scope.environmentKind !== "live" || actor.kind !== "member") throw new ForbiddenError("Live member required");
    const input = parse(z.strictObject({payeeId,amount:z.number().int().min(10000).max(5000000),requestId:z.string().uuid()}),body,"withdrawal");
    await this.audit.record({type:"payments.earnings_requested",message:"Commission withdrawal requested",actor:actor.email,
      actionFamily:"lifecycle",severity:"info",organizationId:scope.organizationId,projectId:scope.projectId,
      environment:scope.environmentKind,resourceType:"finance",resourceId:input.requestId});
    return this.runtime.call(scope, WRITE.scope, "POST", "/payments/earnings/withdrawals", input);
  }

  @Post("finance")
  async financeChange(@Param() params: Record<string,string>, @Body() item: unknown, @Req() req: ConsoleRequest) {
    const proposal = z.object({kind:z.enum(["beneficiary","projectCommission"])}).safeParse(item).success;
    const scope = await this.authorize(params, req, { ...(proposal ? WRITE : OPERATE), action: "project.manage" });
    const identity = actorOf(req);
    const actor = proposal && identity.kind==="member" ? identity.email : requireOperatorPerson(identity);
    await this.audit.record({
      type: "payments.finance_requested", message: "Finance change requested", actor,
      actionFamily: "lifecycle", severity: "info", organizationId: scope.organizationId, projectId: scope.projectId,
      environment: scope.environmentKind, resourceType: "finance", resourceId: scope.projectId,
    });
    return this.runtime.call(scope, OPERATE.scope, "POST", "/admin/payments/finance", { actor, item, projectProposal:proposal });
  }

  @Post("quote")
  async quote(@Param() params: Record<string,string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const scope=await this.authorize(params,req,{...READ,action:"project.finance"});
    const input=parse(z.strictObject({amount:z.number().int().min(1).max(2000000000),
      share:z.number().int().min(0).max(5000000)}),body,"quote");
    return this.runtime.call(scope,READ.scope,"POST","/payments/quote",{amount:input.amount,
      methods:enabledPaymentMethods(scope.environmentKind),
      ...(input.share?{allocations:[{payeeId:"pye_preview",amount:input.share}]}:{})});
  }

  @Post("pilot/send")
  async sendPilot(@Param() params: Record<string,string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const scope = await this.authorize(params, req, { ...OPERATE, action: "project.manage" });
    const actor = requireOperatorPerson(actorOf(req));
    if (scope.environmentKind !== "live") throw new ValidationError("Live project required");
    const input = parse(z.strictObject({payeeId,gross:z.number().int().min(10000).max(5000000),pilotId:z.string().regex(/^frq_[a-z0-9]{24}$/)}),body,"pilot");
    await this.audit.record({type:"payments.pilot_send_requested",message:"Live pilot cash-out requested",actor,
      actionFamily:"lifecycle",severity:"info",organizationId:scope.organizationId,projectId:scope.projectId,
      environment:"live",resourceType:"payout_pilot",resourceId:input.pilotId});
    const result = await this.runtime.call(scope,OPERATE.scope,"POST",`/payouts/payees/${input.payeeId}/cash-out`,{pilotId:input.pilotId,gross:input.gross});
    return parse(z.object({success:z.literal(true),data:z.object({id:payoutId,status:z.string()})}),result,"payout");
  }

  @Get("statement")
  @Header("Cache-Control", "private, no-store")
  async statement(@Param() params: Record<string, string>, @Query() query: unknown, @Req() req: ConsoleRequest) {
    const { month, operator } = parse(z.strictObject({
      month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
      operator: z.literal("1").optional(),
    }), query, "statement");
    const scope = await this.authorize(params, req, { ...READ, action: "project.finance" });
    const actor = operator ? requireOperatorPerson(actorOf(req)) : actorLabel(req);
    await this.audit.record({
      type: "payments.statement_requested", message: "Monthly payment statement requested",
      actionFamily: "lifecycle", severity: "info", actor, organizationId: scope.organizationId, projectId: scope.projectId,
      environment: scope.environmentKind, resourceType: "payment_statement", resourceId: month,
      payload: { operator: Boolean(operator) },
    });
    return this.runtime.call(scope, READ.scope, "GET",
      `/admin/payments/statement?month=${month}${operator ? "&operator=1" : ""}`);
  }

  @Get("overview")
  overview(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const operator = req.consoleActor?.kind==="member" && hasPlatformAccess(req.consoleActor);
    return this.forward(params, req, READ, "GET", "/admin/payouts/overview"+(operator && params.environment==="live" ? "?operator=1" : ""));
  }

  @Get("settings")
  settings(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    return this.forward(params, req, READ, "GET", "/admin/payouts/settings");
  }

  @Put("project-features/:feature")
  async setProjectFeature(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const feature = parse(PROJECT_FEATURE, params.feature, "feature");
    const { enabled } = parse(z.strictObject({ enabled: z.boolean() }), body, "body");
    const scope = await this.authorize(params, req, enabled || params.environment === "test" ? WRITE : OPERATE);
    const actor = actorLabel(req);
    const change = { actor: actorOf(req), feature: PROJECT_FEATURE_KEYS[feature], change: {}, scope, label: actor, gated: enabled };
    return this.gated.apply(change, async (check) => {
      if (enabled) {
        const current = z.object({ data: z.object({ enabled: z.boolean() }) }).parse(
          await this.runtime.call(scope, READ.scope, "GET", `/admin/payouts/project-features/${feature}`)).data.enabled;
        check({ enabled: current });
      }
      const result = await this.runtime.call(scope, OPERATE.scope, "PUT", `/admin/payouts/project-features/${feature}`, { enabled, actor });
      await this.audit.record({
        type: `feature.project_${enabled ? "enabled" : "disabled"}`, message: "Project payout access changed",
        actionFamily: "lifecycle", severity: "info", actor, organizationId: scope.organizationId, projectId: scope.projectId,
        environment: scope.environmentKind, resourceType: "project_feature", resourceId: feature, payload: { enabled },
      });
      return result;
    });
  }

  @Get("project-features/:feature")
  projectFeature(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const feature = parse(PROJECT_FEATURE, params.feature, "feature");
    return this.forward(params, req, READ, "GET", `/admin/payouts/project-features/${feature}`);
  }

  @Get("linked-account")
  linkedAccount(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    return this.forward(params, req, READ, "GET", LINKED);
  }

  @Put("linked-account/enabled")
  async setLinkedAccountEnabled(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const input = z.object({ enabled: z.boolean() }).safeParse(body);
    if (!input.success) throw new ValidationError("enabled must be a boolean");
    const label = actorLabel(req);
    const route = input.data.enabled || params.environment === "test" ? WRITE : OPERATE;
    const write = () => this.linkedMutation(params, req, route, "PUT", "/enabled", { ...input.data, actor: label },
      input.data.enabled ? "project_enabled" : "project_disabled");
    if (!input.data.enabled || req.consoleActor?.kind !== "member") return write();
    const scope = await this.authorize(params, req, WRITE);
    const change = { actor: req.consoleActor, feature: "payouts.merchant_account" as const, change: {}, scope, label, gated: true };
    return this.gated.apply(change, async (check) => {
      const state = z.object({ data: z.object({ projectEnabled: z.boolean() }) })
        .safeParse(await this.runtime.call(scope, READ.scope, "GET", LINKED));
      check({ enabled: state.success && state.data.data.projectEnabled });
      return write();
    });
  }

  @Post("linked-account")
  @Header("Cache-Control", "no-store")
  startLinkedAccount(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    return this.linkedMutation(params, req, WRITE, "POST", "", body, "onboarding_started");
  }

  @Post("linked-account/verification-link")
  @Header("Cache-Control", "no-store")
  reissueLinkedAccountLink(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    return this.linkedMutation(params, req, WRITE, "POST", "/verification-link", body, "link_reissued");
  }

  @Post("linked-account/advance")
  advanceLinkedAccount(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    return this.linkedMutation(params, req, WRITE, "POST", "/advance", body, "onboarding_advanced");
  }

  @Post("linked-account/move")
  moveLinkedAccount(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    return this.linkedMutation(params, req, WRITE, "POST", "/move", body, "project_moved");
  }

  @Post("linked-account/close")
  closeLinkedAccount(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    return this.linkedMutation(params, req, OPERATE, "POST", "/close", body, "closed");
  }

  @Post("settings")
  saveSettings(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const policy = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (policy.testingMax != null || policy.skipTestHold) requireOperatorPerson(actorOf(req));
    return this.forward(params, req, OPERATE, "POST", "/admin/payouts/settings", { ...policy, actor: actorLabel(req) });
  }

  @Get("payees")
  async payees(@Param() params: Record<string, string>, @Query() query: Record<string, string>, @Req() req: ConsoleRequest) {
    const page = await this.forward(params, req, READ, "GET", `/payouts/payees${queryString(query)}`) as { success: true; data: { records: unknown[]; nextCursor?: string } };
    return { ...page, data: { ...page.data, records: page.data.records.map(maskPayee) } };
  }

  @Get("payees/:payeeId")
  async payee(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const id = payeeId.safeParse(params.payeeId);
    if (!id.success) throw new ValidationError("payeeId is invalid");
    const result = await this.forward(params, req, READ, "GET", `/payouts/payees/${id.data}`) as { success: true; data: unknown };
    return { ...result, data: maskPayee(result.data) };
  }

  @Get("payouts")
  async payouts(@Param() params: Record<string, string>, @Query() query: Record<string, string>, @Req() req: ConsoleRequest) {
    return this.forward(params, req, READ, "GET", `/payouts${queryString(query)}`);
  }

  @Post("payouts/:payoutId/resolve")
  async resolve(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const id = payoutId.safeParse(params.payoutId);
    if (!id.success) throw new ValidationError("payoutId is invalid");
    const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
    return this.forward(params, req, OPERATE, "POST", `/admin/payouts/${id.data}/resolve`,
      { outcome: input.outcome, note: input.note, actor: actorLabel(req) });
  }

  private async linkedMutation(params: Record<string, string>, req: ConsoleRequest, route: Route, method: "PUT" | "POST",
    path: string, body: unknown, action: string) {
    const response = await this.forward(params, req, route, method, `${LINKED}${path}`, body);
    const result = z.object({ data: z.object({ id: z.string().regex(/^lac_[A-Za-z0-9]+$/).optional() }) }).safeParse(response);
    await this.audit.record({
      type: `linked_account.${action}`, actionFamily: "lifecycle", severity: "info",
      organizationId: params.organizationId, projectId: params.projectId, environment: params.environment,
      actor: actorLabel(req), resourceType: "linked_account",
      resourceId: (result.success ? result.data.data.id : undefined) ?? params.projectId,
      message: `Linked account ${action.replaceAll("_", " ")}`,
    });
    return response;
  }

  private async authorize(params: Record<string, string>, req: ConsoleRequest, route: Route) {
    const parsed = target.safeParse(params);
    if (!parsed.success) throw new ValidationError("organizationId, projectId and environment (test or live) are required");
    if (!req.consoleActor) throw new ValidationError("Console actor is missing");
    const { organizationId, projectId, environment } = parsed.data;
    await this.access.require(req.consoleActor, organizationId, route.action, { projectId, environmentKind: environment });
    if (route.platformOnly && !hasPlatformAccess(req.consoleActor)) {
      throw new ForbiddenError("Only APICenter platform operators can perform this payout action");
    }

    return { organizationId, projectId, environmentKind: environment };
  }

  private async forward(params: Record<string, string>, req: ConsoleRequest, route: Route, method: "GET" | "POST" | "PUT", path: string,
    body?: unknown): Promise<unknown> {
    return this.runtime.call(await this.authorize(params, req, route), route.scope, method, path, body);
  }
}

@Controller("admin/control-plane/payouts/feature-pauses/:environment")
@UseGuards(ConsoleActorGuard)
export class PayoutPausesController {
  constructor(private readonly runtime: PaymentsRuntimeClient, private readonly audit: AuditEventsService) {}

  @Get()
  list(@Param("environment") rawEnvironment: string, @Req() req: ConsoleRequest) {
    if (!hasPlatformAccess(actorOf(req))) throw new ForbiddenError("Only APICenter platform operators can read payout pauses");
    const environment = parse(target.shape.environment, rawEnvironment, "environment");
    return this.runtime.callPlatform(environment, READ.scope, "GET", "/admin/payouts/feature-pauses");
  }

  @Put(":feature")
  async set(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const actor = requireOperatorPerson(actorOf(req));
    const environment = parse(target.shape.environment, params.environment, "environment");
    const feature = parse(z.enum(["payouts_sending", "payee_wallets", "merchant_account"]), params.feature, "feature");
    const { paused, reason } = parse(z.strictObject({ paused: z.boolean(), reason: z.string().trim().min(1).max(500) }), body, "body");
    const result = await this.runtime.callPlatform(environment, OPERATE.scope, "PUT", `/admin/payouts/feature-pauses/${feature}`,
      { paused, reason, actor });
    await this.audit.record({
      type: paused ? "feature.paused" : "feature.resumed", message: paused ? "Feature paused" : "Feature resumed",
      actionFamily: "lifecycle", severity: "info", actor, environment, resourceType: "feature_pause", resourceId: feature,
      payload: { paused, reason },
    });
    return result;
  }
}

function actorLabel(req: ConsoleRequest): string {
  const actor = req.consoleActor!;
  return actor.kind === "member" ? actor.email : `platform:${actor.id}`;
}

function queryString(query: Record<string, string>): string {
  const parsed = pageQuery.safeParse(query ?? {});
  if (!parsed.success) throw new ValidationError("cursor, limit, payeeId or status is invalid");
  const entries = Object.entries(parsed.data).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]);
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : "";
}
