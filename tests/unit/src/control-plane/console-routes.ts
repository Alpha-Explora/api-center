// Builds every console controller under admin/control-plane from the services a test provides and
// returns their route handlers as one object, so a test can call any console route by name.
// Services a test does not use may be left out.

import type { CapabilityConfigurationService } from "../../../../apps/gateway/src/domains/control-plane/capability-configuration.service";
import { CapabilityConfigurationUseCase } from "../../../../apps/gateway/src/domains/control-plane/capability-configuration.use-case";
import type { ConsoleAccessService } from "../../../../apps/gateway/src/domains/control-plane/console-access.service";
import { ConsoleApplicationsController } from "../../../../apps/gateway/src/domains/control-plane/console-applications.controller";
import { ConsoleConfigurationController } from "../../../../apps/gateway/src/domains/control-plane/console-configuration.controller";
import { ConsoleLiveEnvironmentController } from "../../../../apps/gateway/src/domains/control-plane/console-live-environment.controller";
import { ConsolePeopleController } from "../../../../apps/gateway/src/domains/control-plane/console-people.controller";
import { ConsolePlansController } from "../../../../apps/gateway/src/domains/control-plane/console-plans.controller";
import { ConsoleProjectsController } from "../../../../apps/gateway/src/domains/control-plane/console-projects.controller";
import { ConsolePublishedApisController } from "../../../../apps/gateway/src/domains/control-plane/console-published-apis.controller";
import type { ControlPlaneAdminService } from "../../../../apps/gateway/src/domains/control-plane/control-plane-admin.service";
import { FeatureGatedChange } from "../../../../apps/gateway/src/domains/control-plane/features/feature-gated-change";
import type { FeatureNotifications } from "../../../../apps/gateway/src/domains/control-plane/features/feature-notifications";
import type { LiveEnvironmentService } from "../../../../apps/gateway/src/domains/control-plane/live-environment.service";
import type { MemberInviteService } from "../../../../apps/gateway/src/domains/control-plane/member-invite.service";
import type { OrganizationPeopleService } from "../../../../apps/gateway/src/domains/control-plane/organization-people.service";
import type { PublishedApiService } from "../../../../apps/gateway/src/domains/control-plane/published-api.service";
import type { QuotaService } from "../../../../apps/gateway/src/domains/control-plane/quota.service";
import type { WorkloadBindingService } from "../../../../apps/gateway/src/domains/control-plane/workload-binding.service";

export interface ConsoleServices {
  access: ConsoleAccessService;
  controlPlane?: ControlPlaneAdminService;
  people?: OrganizationPeopleService;
  quotas?: QuotaService;
  live?: LiveEnvironmentService;
  configuration?: CapabilityConfigurationService;
  apis?: PublishedApiService;
  workloads?: WorkloadBindingService;
  invites?: MemberInviteService;
  notifications?: FeatureNotifications;
}

type Routes<T> = { [K in keyof T]: T[K] };
export type ConsoleRoutes = Routes<ConsolePeopleController> &
  Routes<ConsoleProjectsController> &
  Routes<ConsolePlansController> &
  Routes<ConsoleLiveEnvironmentController> &
  Routes<ConsoleConfigurationController> &
  Routes<ConsolePublishedApisController> &
  Routes<ConsoleApplicationsController>;

export function consoleRoutes(services: ConsoleServices): ConsoleRoutes {
  const missing = {} as never;
  const { access } = services;
  const controlPlane = services.controlPlane ?? missing;
  const gated = new FeatureGatedChange(services.notifications);
  const controllers: object[] = [
    new ConsolePeopleController(access, services.people ?? missing, services.invites),
    new ConsoleProjectsController(controlPlane, access),
    new ConsolePlansController(access, services.quotas ?? missing, gated),
    new ConsoleLiveEnvironmentController(access, services.live ?? missing),
    new ConsoleConfigurationController(access, new CapabilityConfigurationUseCase(services.configuration ?? missing, access)),
    new ConsolePublishedApisController(access, services.apis ?? missing),
    new ConsoleApplicationsController(controlPlane, access, services.workloads ?? missing, gated),
  ];
  const routes: Record<string, unknown> = {};
  for (const controller of controllers) {
    const prototype = Object.getPrototypeOf(controller) as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (name === "constructor" || typeof prototype[name] !== "function") continue;
      if (name in routes) throw new Error(`Two console controllers define ${name}`);
      routes[name] = (prototype[name] as (...args: unknown[]) => unknown).bind(controller);
    }
  }
  return routes as unknown as ConsoleRoutes;
}
