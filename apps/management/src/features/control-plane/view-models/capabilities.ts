"use client";
import { useQuery } from "@tanstack/react-query";
import { capabilityConfiguration } from "../data/capability-configuration";
import { controlPlane } from "../data/control-plane-repository";
import { paymentsMerchant, paymentsMerchantKey } from "../data/payments-merchant";
import type { EmailSenderBody, GauthBody } from "../model/capability-configuration";
import type { OtpSettingsBody } from "../model/otp-settings";
import type { SmsSenderBody } from "../model/sms-sender";
import { configurationKey } from "./configuration-key";
import { useControlPlaneMutation, type MutationCallbacks } from "./mutation";
import { useProjectEnvironment } from "./project-environment";
import { cpKeys } from "./query-keys";

// Capability switches and per-capability settings of the current project environment.

function useScope() {
  const { organizationId, project, kind } = useProjectEnvironment();
  return { organizationId, projectId: project.id, kind };
}

/** Turns a capability on or off; the project (and its environments' capability lists) is refreshed. */
export function useSetCapability(callbacks?: MutationCallbacks<unknown, { capability: string; on: boolean }>) {
  const { organizationId, projectId, kind } = useScope();
  return useControlPlaneMutation(
    (input: { capability: string; on: boolean }) => controlPlane.setCapability(organizationId, projectId, kind, input.capability, input.on),
    { invalidates: () => [cpKeys.project(organizationId, projectId)] },
    callbacks,
  );
}

/**
 * Whether the organization may use payments. Read-only and best effort: if it fails, the toggle still works
 * and the gateway explains a refusal. It changes only when a platform operator binds a merchant.
 */
export function usePaymentsMerchant(options: { enabled: boolean }) {
  const { organizationId } = useScope();
  return useQuery({
    queryKey: paymentsMerchantKey(organizationId),
    queryFn: () => paymentsMerchant.binding(organizationId),
    enabled: options.enabled,
    staleTime: 5 * 60_000,
  });
}

/** One capability's settings; loaded only while its sheet is open. */
function useConfiguration<T>(capability: string, load: (scope: ReturnType<typeof useScope>) => Promise<T>, enabled: boolean) {
  const scope = useScope();
  return useQuery({
    queryKey: configurationKey(scope.organizationId, scope.projectId, scope.kind, capability),
    queryFn: () => load(scope),
    enabled,
  });
}

/** A change to one or more capabilities' settings, refreshing those settings. */
function useConfigurationChange<TData, TVariables>(
  capabilities: readonly string[],
  change: (scope: ReturnType<typeof useScope>, variables: TVariables) => Promise<TData>,
  callbacks?: MutationCallbacks<TData, TVariables>,
) {
  const scope = useScope();
  return useControlPlaneMutation(
    (variables: TVariables) => change(scope, variables),
    { invalidates: () => capabilities.map((capability) => configurationKey(scope.organizationId, scope.projectId, scope.kind, capability)) },
    callbacks,
  );
}

export const useEmailSender = (options: { enabled: boolean }) => useConfiguration("email", capabilityConfiguration.emailSender, options.enabled);
export const useSaveEmailSender = (callbacks?: MutationCallbacks<Awaited<ReturnType<typeof capabilityConfiguration.saveEmailSender>>, EmailSenderBody>) =>
  useConfigurationChange(["email"], capabilityConfiguration.saveEmailSender, callbacks);

export const useSmsSender = (options: { enabled: boolean }) => useConfiguration("sms", capabilityConfiguration.smsSender, options.enabled);
export const useSaveSmsSender = (callbacks?: MutationCallbacks<Awaited<ReturnType<typeof capabilityConfiguration.saveSmsSender>>, SmsSenderBody>) =>
  useConfigurationChange(["sms"], capabilityConfiguration.saveSmsSender, callbacks);
export const useClearSmsSender = (callbacks?: MutationCallbacks<unknown, void>) =>
  useConfigurationChange(["sms"], (scope) => capabilityConfiguration.clearSmsSender(scope), callbacks);

type DeliveryPolicy = { dailyLimit?: number | null; allowedPrefixes?: string[] | null };
/** SMS and OTP share delivery limits, so both settings are refreshed. */
export const useSaveSmsDeliverySettings = (capability: "sms" | "otp", callbacks?: MutationCallbacks<unknown, DeliveryPolicy>) =>
  useConfigurationChange(["sms", "otp"], (scope, policy: DeliveryPolicy) => capabilityConfiguration.saveSmsDeliverySettings(scope, capability, policy), callbacks);

export const useOtpSettings = (options: { enabled: boolean }) => useConfiguration("otp", capabilityConfiguration.otpSettings, options.enabled);
export const useSaveOtpSettings = (callbacks?: MutationCallbacks<unknown, OtpSettingsBody>) =>
  useConfigurationChange(["otp"], capabilityConfiguration.saveOtpSettings, callbacks);
export const useResetOtpSettings = (callbacks?: MutationCallbacks<unknown, void>) =>
  useConfigurationChange(["otp"], (scope) => capabilityConfiguration.resetOtpSettings(scope), callbacks);

export const useGauthConfiguration = (options: { enabled: boolean }) => useConfiguration("gauth", capabilityConfiguration.gauth, options.enabled);
export const useSaveGauth = (callbacks?: MutationCallbacks<unknown, GauthBody>) => useConfigurationChange(["gauth"], capabilityConfiguration.saveGauth, callbacks);
export const useDeleteGauth = (callbacks?: MutationCallbacks<unknown, void>) =>
  useConfigurationChange(["gauth"], (scope) => capabilityConfiguration.deleteGauth(scope), callbacks);
