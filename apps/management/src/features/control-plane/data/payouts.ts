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
  code: z.string(), gross: z.string(), settled: z.string(), unreconciled: z.string(), reserved: z.string(),
  fees: z.string(), losses: z.string(), committed: z.string(), transit: z.string(), disbursed: z.string(), balance: z.string(),
  policy: z.object({ bps: z.number(), fixed: z.string() }).nullable(),
  disputes: z.array(z.object({ dispute_id: z.string(), status: z.string(), amount: z.string(), currency: z.string(), resource_id: z.string().nullable() })),
  requests: z.array(z.object({
    id: z.string(), kind: z.string(), amount: z.string(), fee: z.string(), bps: z.number(), fixed: z.string(),
    evidence: z.string(), requested_by: z.string(), resource_id: z.string().nullable(), approved: z.boolean().nullable(),
    reviewed_by: z.string().nullable(),
  })),
});

export const payouts = {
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
