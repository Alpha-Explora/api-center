import { formatQuotaLimit, quotaFormToBody, WINDOW_PRESETS, type QuotaForm, type QuotaFormErrors, type QuotaPolicy } from "./quotas";

export type QuotaPolicyChange = {
  capability?: string | null;
  windowSeconds?: number;
  maxRequests?: number;
  mode?: "enforce" | "observe";
};

export function policyToForm(policy: QuotaPolicy): QuotaForm {
  const preset = WINDOW_PRESETS.some((entry) => entry.seconds === policy.windowSeconds);
  return {
    capability: policy.capability ?? "",
    window: preset ? String(policy.windowSeconds) : "custom",
    customSeconds: preset ? "" : String(policy.windowSeconds),
    maxRequests: String(policy.maxRequests),
    mode: policy.mode,
  };
}

export type QuotaChangeResult = { kind: "invalid"; errors: QuotaFormErrors } | { kind: "unchanged" } | { kind: "change"; change: QuotaPolicyChange };

export function quotaPolicyChange(policy: QuotaPolicy, form: QuotaForm): QuotaChangeResult {
  const parsed = quotaFormToBody(form, policy.environmentKind);
  if (!parsed.ok) return { kind: "invalid", errors: parsed.errors };
  const next = parsed.body;
  const change: QuotaPolicyChange = {};
  const capability = next.capability ?? null;
  if (capability !== policy.capability) change.capability = capability;
  if (next.windowSeconds !== policy.windowSeconds) change.windowSeconds = next.windowSeconds;
  if (next.maxRequests !== policy.maxRequests) change.maxRequests = next.maxRequests;
  if (next.mode !== policy.mode) change.mode = next.mode;
  return Object.keys(change).length === 0 ? { kind: "unchanged" } : { kind: "change", change };
}

export function tightensLivePolicy(policy: QuotaPolicy, change: QuotaPolicyChange): boolean {
  if (policy.environmentKind !== "live" || policy.status !== "active") return false;
  const mode = change.mode ?? policy.mode;
  if (mode !== "enforce") return false;
  return (
    change.mode === "enforce" ||
    (change.maxRequests !== undefined && change.maxRequests < policy.maxRequests) ||
    (change.windowSeconds !== undefined && change.windowSeconds > policy.windowSeconds) ||
    (change.capability === null && policy.capability !== null) ||
    (change.capability !== undefined && change.capability !== null && change.capability !== policy.capability)
  );
}

export function quotaPolicyName(policy: Pick<QuotaPolicy, "maxRequests" | "windowSeconds" | "capability">): string {
  const limit = formatQuotaLimit(policy.maxRequests, policy.windowSeconds);
  return policy.capability ? `${limit} (${policy.capability})` : limit;
}
