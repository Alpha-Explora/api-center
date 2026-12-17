import { z } from "zod";
import type { EnvironmentKind } from "../control-plane.types";

export const FEATURE_KEYS = [
  "plan.upgrade", "payments.live", "payouts.sending", "payouts.merchant_account", "payouts.payee_wallets",
  "sms.sender", "email.sender", "sms.daily_limit", "sms.international",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type FeatureRelease = "available" | "pilot" | "coming_soon";
export type FeatureContext = { environment: EnvironmentKind; current: Record<string, unknown> };

const environments: readonly EnvironmentKind[] = ["test", "live"];
const planKeys = ["starter", "standard", "pro", "enterprise"] as const;
export const pilotInput = z.strictObject({ withdrawalId:z.string().uuid().optional(),projectWithdrawal:z.boolean().optional(), holdException: z.literal(true).optional(), payeeId: z.string().regex(/^pye_[a-zA-Z0-9]+$/), gross: z.number().int().min(10000).max(5000000), hours: z.number().int().min(1).max(24) });
export const pilotApproval = pilotInput.extend({ sponsored:z.literal(true).optional(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), last4: z.string().regex(/^\d{4}$/) });
const empty = z.strictObject({});
export const smsDailyLimit = z.number().int().min(1).max(2_147_483_647);
export const smsPrefixes = z.array(z.string().regex(/^\+[1-9]\d{0,3}$/)).min(1).max(100)
  .transform((prefixes) => [...new Set(prefixes)].sort());
export const SMS_DAILY_LIMIT_DEFAULT = 500;
export const SMS_DEFAULT_PREFIXES = ["+63"];

type Definition<C extends Record<string, unknown>> = {
  title: string;
  description: string;
  release: Readonly<Record<EnvironmentKind, FeatureRelease>>;
  environments: readonly EnvironmentKind[];
  requestsIn: readonly EnvironmentKind[];
  change: z.ZodType<C>;
  needsApproval(change: C, context: FeatureContext): boolean;
  summary(change: C): string;
};

function allowedLimit(current: Record<string, unknown>): number {
  const fallback = typeof current.defaultDailyLimit === "number" ? current.defaultDailyLimit : SMS_DAILY_LIMIT_DEFAULT;
  return typeof current.dailyLimit === "number" ? Math.max(current.dailyLimit, fallback) : fallback;
}

function define<C extends Record<string, unknown>>(definition: Definition<C>) {
  return {
    ...definition,
    needsApproval: (change: unknown, context: FeatureContext) => definition.needsApproval(definition.change.parse(change), context),
    summary: (change: unknown) => definition.summary(definition.change.parse(change)),
  };
}

const available = { release: { test: "available", live: "available" }, environments, requestsIn: environments } as const;
const testOnlyForNow = { release: { test: "available", live: "coming_soon" }, environments, requestsIn: ["live"] } as const;
const liveNeedsApproval = (_: unknown, { environment, current }: FeatureContext) => environment === "live" && current.enabled !== true;
export const FEATURE_CATALOG = {
  "plan.upgrade": define({
    ...available, title: "Pro or Enterprise plan", description: "Use a higher service plan.",
    change: z.strictObject({ planKey: z.enum(planKeys) }),
    needsApproval: ({ planKey }, { current }) =>
      planKeys.indexOf(planKey) >= 2 && planKeys.indexOf(planKey) > planKeys.findIndex((key) => key === current.planKey),
    summary: ({ planKey }) => `Switch to the ${planKey} plan`,
  }),
  "payments.live": define({
    ...available, title: "Payments in live", description: "Use payments in the live environment.", environments: ["live"], requestsIn: ["live"],
    change: empty, needsApproval: (_, { environment, current }) => environment === "live" && current.enabled !== true,
    summary: () => "Enable live payments",
  }),
  "payouts.sending": define({
    ...testOnlyForNow, release: { test: "available", live: "pilot" }, title: "Sending payouts", description: "Pay payees from the money your project collects.",
    change: z.union([pilotApproval,empty]), needsApproval: liveNeedsApproval,
    summary: (input) => "gross" in input ? `One cash-out of PHP ${(Number(input.gross)/100).toFixed(2)} for ${input.payeeId} ending ${input.last4} within ${input.hours}h${input.holdException ? " · LIVE TEST · waive destination hold once, expires no later than the testing window" : ""}` : "Sending payouts",
  }),
  "payouts.merchant_account": define({
    ...testOnlyForNow, title: "Project merchant account", description: "Onboard a project-owned merchant account.",
    change: empty, needsApproval: liveNeedsApproval,
    summary: () => "Enable project merchant onboarding",
  }),
  "payouts.payee_wallets": define({
    ...testOnlyForNow, release: { test: "pilot", live: "coming_soon" }, title: "Payee wallet onboarding",
    description: "Verify and activate payee wallets.",
    change: empty, needsApproval: liveNeedsApproval,
    summary: () => "Enable test payee wallet onboarding",
  }),
  "sms.sender": define({
    ...available, title: "SMS sender ID", description: "Pin a sender ID for SMS messages.", requestsIn: ["live"],
    change: z.strictObject({
      senderId: z.string().trim().regex(/^(?:\+[1-9]\d{6,14}|(?=[A-Za-z0-9 ]*[A-Za-z])[A-Za-z0-9 ]{1,11})$/),
    }),
    needsApproval: ({ senderId }, { environment, current }) => environment === "live" && senderId !== current.senderId,
    summary: ({ senderId }) => `Pin sender ID ${senderId}`,
  }),
  "email.sender": define({
    ...available, title: "Email sender", description: "Set a sender address or raise the email sending limit.",
    change: z.strictObject({ fromAddress: z.email().max(320), dailyLimit: smsDailyLimit.nullable() }),
    needsApproval: ({ fromAddress, dailyLimit }, { environment, current }) =>
      (environment === "live" && fromAddress !== current.fromAddress) || (dailyLimit !== null && dailyLimit > allowedLimit(current)),
    summary: ({ fromAddress, dailyLimit }) => `Send email from ${fromAddress}${dailyLimit === null ? "" : ` with a daily limit of ${dailyLimit}`}`,
  }),
  "sms.daily_limit": define({
    ...available, title: "Higher SMS limit", description: "Raise the daily SMS and OTP text limit.",
    change: z.strictObject({ dailyLimit: smsDailyLimit.nullable() }),
    needsApproval: ({ dailyLimit }, { current }) => dailyLimit !== null && dailyLimit > allowedLimit(current),
    summary: ({ dailyLimit }) => `Set daily SMS limit to ${dailyLimit ?? SMS_DAILY_LIMIT_DEFAULT}`,
  }),
  "sms.international": define({
    ...available, title: "SMS to other countries", description: "Send SMS and OTP texts to additional countries.",
    change: z.strictObject({ prefixes: smsPrefixes }),
    needsApproval: ({ prefixes }, { current }) => {
      const allowed = Array.isArray(current.prefixes) ? current.prefixes : SMS_DEFAULT_PREFIXES;
      return prefixes.some((prefix) => !SMS_DEFAULT_PREFIXES.includes(prefix) && !allowed.includes(prefix));
    },
    summary: ({ prefixes }) => `Allow SMS to ${prefixes.join(", ")}`,
  }),
};

export const featureKeySchema = z.enum(FEATURE_KEYS);

export function featureDefinition(key: string) {
  const parsed = featureKeySchema.safeParse(key);
  return parsed.success ? FEATURE_CATALOG[parsed.data] : undefined;
}
