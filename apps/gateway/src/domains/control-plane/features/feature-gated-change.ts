// One console change that a feature gate may hold back: the gate is checked against the state the
// change is about to replace, the change is written, and a platform operator's override of the gate
// is announced afterwards. Console routes use this instead of repeating those three steps.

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
  /** The audit label of the actor, for the override notification. */
  label: string;
  /** False when this particular change needs no gate (a downgrade, a disable, a test-only setting). */
  gated: boolean;
}

/** Checks the gate against `current`; throws when the actor may not make the change. */
export type GateCheck = (current: FeatureContext["current"]) => void;

@Injectable()
export class FeatureGatedChange {
  constructor(@Optional() private readonly notifications?: FeatureNotifications) {}

  /**
   * Runs `write`, which must call the check it is given with the current state before changing
   * anything (ideally under the same lock as the write, so the state cannot change in between).
   */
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
