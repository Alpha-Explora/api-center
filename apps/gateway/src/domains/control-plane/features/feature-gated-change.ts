import { Injectable, Optional } from "@nestjs/common";
import type { ConsoleActor } from "../console-access.policy";
import type { EnvironmentScope } from "../control-plane-admin.service";
import type { FeatureContext, FeatureKey } from "./feature-catalog";
import { assertFeatureAllowed } from "./feature-gate";
import { FeatureNotifications } from "./feature-notifications";

export interface GatedChange {
  actor: ConsoleActor;
  feature: FeatureKey;
  change: Record<string, unknown>;
  scope: EnvironmentScope;
  label: string;
  gated: boolean;
}

export type GateCheck = (current: FeatureContext["current"]) => void;

@Injectable()
export class FeatureGatedChange {
  constructor(@Optional() private readonly notifications?: FeatureNotifications) {}

  async apply<T>(input: GatedChange, write: (check: GateCheck) => Promise<T>): Promise<T> {
    let override = false;
    const result = await write((current) => {
      if (!input.gated) return;
      const outcome = assertFeatureAllowed(input.actor, input.feature, input.change, { environment: input.scope.environmentKind, current });
      override = outcome === "override";
    });
    if (override) await this.notifications?.override(input.scope, input.feature, input.change, input.label);
    return result;
  }
}
