import type { EnvironmentKind } from "../model/control-plane";
import { z } from "zod";
import {
  linkedAccountSchema,
  onboardingSchema,
  pageSchema,
  payeeDetailSchema,
  payeeSchema,
  payoutOverviewSchema,
  payoutPolicySchema,
  payoutSchema,
  type PayoutPolicy,
  type LinkedAccountAction,
  type PayoutStatus,
} from "../model/payouts";
import { call, env, send } from "./http";

type Scope = { organizationId: string; projectId: string; kind: EnvironmentKind };

const base = ({ organizationId, projectId, kind }: Scope) => `${env(organizationId, projectId, kind)}/payouts`;

function query(values: Record<string, string | undefined>): string {
  const entries = Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1]));
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : "";
}

export const statementSchema = z.object({
  code: z.string(), projectId: z.string(), environment: z.string(), month: z.string(), asOf: z.string(),
  records: z.array(z.record(z.string(), z.string().nullable())),
  journal: z.array(z.object({ kind: z.string(), amount: z.string() })),
});

const financeSchema = z.object({
  revenueByPayee:z.array(z.object({payeeId:z.string(),payments:z.number(),gross:z.string(),commission:z.string(),proceeds:z.string()})).optional(),
  cashouts:z.array(z.object({withdrawalId:z.string(),projectWithdrawal:z.boolean(),sponsored:z.boolean(),payeeId:z.string(),amount:z.string(),expiresAt:z.string().nullable()})).optional(),
  beneficiaries:z.array(z.object({id:z.string(),payeeId:z.string(),name:z.string(),last4:z.string().nullable(),
    evidence:z.string(),requester:z.string(),approved:z.boolean().nullable(),valid:z.boolean()})).optional(),
  earnings:z.object({model:z.string().optional(),beneficiary:z.object({payeeId:z.string(),valid:z.boolean()}).nullish(),marketplace:z.boolean(),pending:z.string(),earned:z.string(),available:z.string(),
    reserved:z.string(),withdrawn:z.string(),nextAvailability:z.string().nullable()}).optional(),
  statements:z.array(z.object({month:z.string(),totals:z.record(z.string(),z.string())})).optional(),
  portfolio:z.array(z.object({code:z.string(),method:z.string(),gross:z.string(),processing:z.string(),commission:z.string(),
    payments:z.number(),pending:z.number(),refunds:z.number(),disputes:z.number()})).optional(),
  pilot: z.object({sponsored:z.boolean().optional(),holdException:z.boolean().optional(),id:z.string(),payeeId:z.string(),gross:z.number(),expiresAt:z.string(),last4:z.string().nullable(),valid:z.boolean()}).nullish(),
  code: z.string(), gross: z.string(), settled: z.string(), unreconciled: z.string(), reserved: z.string(),
  processing:z.string().optional(),commission:z.string().optional(),fees: z.string(), losses: z.string(), committed: z.string(), transit: z.string(), disbursed: z.string(), balance: z.string(),
  policy: z.object({ rules:z.record(z.string(),z.unknown()).optional(),bps: z.number(), fixed: z.string() }).nullable(),
  disputes: z.array(z.object({ dispute_id: z.string(), status: z.string(), amount: z.string(), currency: z.string(), resource_id: z.string().nullable() })),
  requests: z.array(z.object({
    id: z.string(), kind: z.string(), amount: z.string(), fee: z.string(), bps: z.number(), fixed: z.string(),
    rules:z.record(z.string(),z.unknown()).optional(),evidence: z.string(), requested_by: z.string(), resource_id: z.string().nullable(), approved: z.boolean().nullable(),
    reviewed_by: z.string().nullable(),
  })),
});

export const payouts = {
  withdraw: (scope:Scope,input:{payeeId:string;amount:number;requestId:string}) =>
    call(z.object({requestId:z.string(),allocationId:z.string()}),base(scope)+"/earnings/withdrawals",send("POST",input)),
  quote: (scope:Scope,amount:number,share:number)=> call(z.object({quotes:z.array(z.object({method:z.string(),
    processing:z.number(),platform:z.number(),marketplaceCommission:z.number().optional(),projectNet:z.number(),reason:z.string().nullable(),allocations:z.array(z.object({amount:z.number()}))}))}),
    base(scope)+"/quote",send("POST",{amount,share})),
  sendPilot: (scope: Scope, pilotId:string, payeeId:string,gross:number) => call(z.object({id:z.string(),status:z.string()}),
    base(scope)+"/pilot/send",send("POST",{pilotId,payeeId,gross})),
  finance: (scope: Scope, operator: boolean) =>
    call(financeSchema, base(scope) + "/finance" + (operator ? "?operator=1" : "")),
  changeFinance: (scope: Scope, item: unknown) => call(financeSchema, base(scope) + "/finance", send("POST", item)),
  statement: (scope: Scope, month: string, operator: boolean) =>
    call(statementSchema, `${base(scope)}/statement?month=${encodeURIComponent(month)}${operator ? "&operator=1" : ""}`),
  linkedAccount: (scope: Scope) => call(linkedAccountSchema, `${base(scope)}/linked-account`),
  updateLinkedAccount: async (scope: Scope, action: LinkedAccountAction) => {
    const path = `${base(scope)}/linked-account`;
    switch (action.kind) {
      case "enabled":
        await call(z.object({ enabled: z.boolean() }), `${path}/enabled`, send("PUT", { enabled: action.enabled }));
        return null;
      case "start":
        return (await call(onboardingSchema, path, send("POST", action.details))).verification;
      case "verification-link":
        return (await call(onboardingSchema, `${path}/verification-link`, send("POST", {
          id: action.id, requestKey: action.requestKey,
        }))).verification;
      case "advance":
        await call(onboardingSchema, `${path}/advance`, send("POST", { id: action.id }));
        return null;
      case "close":
      case "move":
        await call(z.object({ id: z.string() }), `${path}/${action.kind}`, send("POST", {
          id: action.id, ...(action.kind === "move" ? { target: action.target } : {}),
        }));
        return null;
    }
  },
  overview: (scope: Scope) => call(payoutOverviewSchema, `${base(scope)}/overview`),
  settings: (scope: Scope) => call(payoutPolicySchema, `${base(scope)}/settings`),
  saveSettings: (scope: Scope, policy: PayoutPolicy) => call(payoutPolicySchema, `${base(scope)}/settings`, send("POST", policy)),
  payees: (scope: Scope, cursor?: string) => call(pageSchema(payeeSchema), `${base(scope)}/payees${query({ cursor, limit: "50" })}`),
  payee: (scope: Scope, payeeId: string) => call(payeeDetailSchema, `${base(scope)}/payees/${encodeURIComponent(payeeId)}`),
  list: (scope: Scope, filters: { status?: PayoutStatus; payeeId?: string; cursor?: string } = {}) =>
    call(pageSchema(payoutSchema), `${base(scope)}/payouts${query({ ...filters, limit: "50" })}`),
  resolve: (scope: Scope, payoutId: string, outcome: "paid" | "failed", note: string) =>
    call(payoutSchema, `${base(scope)}/payouts/${encodeURIComponent(payoutId)}/resolve`, send("POST", { outcome, note })),
};
