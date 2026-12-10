// What a console member may change in a capability runtime's configuration, and how a change that
// spans two runtimes stays consistent.
//
// SMS and OTP share one delivery policy (daily limit and allowed country prefixes): a change to
// either is written to both. The sibling runtime is written first, then the requested one; if the
// requested write fails, the sibling's previous values are written back, so the two never disagree.

import { Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { ForbiddenError } from "@shared/errors";
import { CapabilityConfigurationService } from "./capability-configuration.service";
import { ConsoleAccessService } from "./console-access.service";
import { canPerform, hasPlatformAccess, type ConsoleActor } from "./console-access.policy";
import { actorLabel } from "./console-actor.guard";
import type { EnvironmentScope } from "./control-plane-admin.service";
import { currentConfiguration } from "./features/feature-appliers";
import { assertFeatureAllowed } from "./features/feature-gate";

const DELIVERY_POLICY_FIELDS = ["dailyLimit", "allowedPrefixes"] as const;
type DeliveryPolicy = Partial<Record<(typeof DELIVERY_POLICY_FIELDS)[number], unknown>>;

@Injectable()
export class CapabilityConfigurationUseCase {
  private readonly logger = new Logger(CapabilityConfigurationUseCase.name);

  constructor(
    private readonly configuration: CapabilityConfigurationService,
    private readonly access: ConsoleAccessService,
  ) {}

  read(scope: EnvironmentScope, capability: string, actor: ConsoleActor) {
    return this.configuration.configure(scope, capability, "GET", undefined, actorLabel(actor));
  }

  remove(scope: EnvironmentScope, capability: string, actor: ConsoleActor) {
    return this.configuration.configure(scope, capability, "DELETE", undefined, actorLabel(actor));
  }

  /** Applies a configuration change after the feature gates its fields fall under. Returns the runtime's answer. */
  async write(scope: EnvironmentScope, capability: string, body: unknown, actor: ConsoleActor) {
    if (capability === "otp") await this.requireOtpTemplateEditor(scope, actor, body);
    const label = actorLabel(actor);
    const change = z.record(z.string(), z.unknown()).safeParse(body);
    const deliveryPolicy: DeliveryPolicy = {};
    if (change.success && (capability === "sms" || capability === "otp" || capability === "email")) {
      const values = change.data;
      const gateSender = capability === "email" || (capability === "sms" && scope.environmentKind === "live" && "senderId" in values);
      const gateSms = capability !== "email" && DELIVERY_POLICY_FIELDS.some((field) => field in values);
      if (gateSms) for (const field of DELIVERY_POLICY_FIELDS) if (field in values) deliveryPolicy[field] = values[field];
      if (!hasPlatformAccess(actor) && (gateSender || gateSms)) {
        const current = await currentConfiguration(this.configuration, scope, capability, label);
        const context = { environment: scope.environmentKind, current };
        if (capability === "email") {
          assertFeatureAllowed(actor, "email.sender", { fromAddress: values.fromAddress, dailyLimit: values.dailyLimit ?? null }, context);
        }
        if (gateSender && capability === "sms") assertFeatureAllowed(actor, "sms.sender", { senderId: values.senderId }, context);
        if (gateSms) {
          const other = await currentConfiguration(this.configuration, scope, sibling(capability), label);
          for (const state of [context, { environment: scope.environmentKind, current: other }]) {
            if ("dailyLimit" in deliveryPolicy) assertFeatureAllowed(actor, "sms.daily_limit", { dailyLimit: deliveryPolicy.dailyLimit }, state);
            if ("allowedPrefixes" in deliveryPolicy && deliveryPolicy.allowedPrefixes !== null) {
              assertFeatureAllowed(actor, "sms.international", { prefixes: deliveryPolicy.allowedPrefixes }, state);
            }
          }
        }
      }
    }
    if (Object.keys(deliveryPolicy).length === 0 || (capability !== "sms" && capability !== "otp")) {
      return this.configuration.configure(scope, capability, "PUT", body, label);
    }
    return this.writeWithSibling(scope, capability, body, deliveryPolicy, label);
  }

  private async writeWithSibling(scope: EnvironmentScope, capability: "sms" | "otp", body: unknown, policy: DeliveryPolicy, label: string) {
    const other = sibling(capability);
    const previous = await this.configuration.configure(scope, other, "GET", undefined, label);
    const restore = Object.fromEntries(Object.keys(policy).map((field) => [field, fieldOf(previous, field)]));
    // A failure here changes nothing: the requested runtime has not been written yet.
    await this.configuration.configure(scope, other, "PUT", policy, label);
    try {
      return await this.configuration.configure(scope, capability, "PUT", body, label);
    } catch (error) {
      try {
        await this.configuration.configure(scope, other, "PUT", restore, label);
      } catch (restoreError) {
        this.logger.error(
          `The ${other} delivery policy of ${scope.projectId} (${scope.environmentKind}) could not be restored after the ${capability} change failed: ${
            restoreError instanceof Error ? restoreError.message : String(restoreError)
          }`,
        );
      }
      throw error;
    }
  }

  /**
   * The OTP message template is text APICenter sends through its own SMS and email senders, so
   * changing it follows the live write rule in both environments: a project admin. Clearing it (back
   * to the platform's text) or saving the current template unchanged keeps the environment's rule, so
   * a developer can still change code length, expiry and attempts in test.
   */
  private async requireOtpTemplateEditor(scope: EnvironmentScope, actor: ConsoleActor, body: unknown) {
    const requested = otpTemplateOf(body);
    if (requested === null) return;
    const access = await this.access.accessFor(actor, scope.organizationId);
    if (canPerform(actor, access, "environment.write", { projectId: scope.projectId, environmentKind: "live" })) return;
    const current = await this.configuration.configure(scope, "otp", "GET", undefined, actorLabel(actor));
    if (otpTemplateOf(current) === requested) return;
    throw new ForbiddenError("Changing the OTP message template needs a project admin");
  }
}

function sibling(capability: "sms" | "otp"): "sms" | "otp" {
  return capability === "sms" ? "otp" : "sms";
}

/** A field of a runtime's configuration answer, or null (the platform default) when it has none. */
function fieldOf(configuration: unknown, field: string): unknown {
  const record = configuration && typeof configuration === "object" ? (configuration as Record<string, unknown>) : {};
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : record;
  return data[field] ?? null;
}

function otpTemplateOf(value: unknown): string | null {
  const template = value && typeof value === "object" ? (value as { messageTemplate?: unknown }).messageTemplate : undefined;
  return typeof template === "string" && template.trim() ? template.trim() : null;
}
