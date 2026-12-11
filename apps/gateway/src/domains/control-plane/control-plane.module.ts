import { Module } from "@nestjs/common";
import { WhoAmIController } from "./whoami.controller";
import { DatabaseModule } from "@database/database.module";
import { AuthModule } from "@auth/auth.module";
import { ConsolePeopleController } from "./console-people.controller";
import { ConsoleProjectsController } from "./console-projects.controller";
import { ConsolePlansController } from "./console-plans.controller";
import { ConsoleLiveEnvironmentController } from "./console-live-environment.controller";
import { ConsoleConfigurationController } from "./console-configuration.controller";
import { ConsolePublishedApisController } from "./console-published-apis.controller";
import { ConsoleApplicationsController } from "./console-applications.controller";
import { CapabilityConfigurationUseCase } from "./capability-configuration.use-case";
import { FeatureGatedChange } from "./features/feature-gated-change";
import { PaymentsMerchantController } from "./payments-merchant.controller";
import { PayoutPausesController, PayoutsConsoleController } from "./payouts-console.controller";
import { ConsoleRuntimeContextService } from "./console-runtime-context.service";
import { ControlPlaneAdminService } from "./control-plane-admin.service";
import { ApplicationAccessService } from "./application-access.service";
import { RuntimeContextSigner } from "./runtime-context.signer";
import { ConsoleAccessService } from "./console-access.service";
import { OrganizationPeopleService } from "./organization-people.service";
import { ConsoleActorGuard } from "./console-actor.guard";
import { QuotaService } from "./quota.service";
import { LiveEnvironmentService } from "./live-environment.service";
import { CapabilityConfigurationService } from "./capability-configuration.service";
import { PublishedApiService } from "./published-api.service";
import { WorkloadTokenVerifier } from "./workload-identity";
import { WorkloadBindingService } from "./workload-binding.service";
import { TestRecipientsController } from "./test-recipients.controller";
import { TestRecipientsService } from "./test-recipients.service";
import { ApprovalsModule } from "@approvals/approvals.module";
import { OrganizationAdminController } from "./organization-admin.controller";
import { OrganizationAdminService } from "./organization-admin.service";
import { ApprovalsQueueController } from "./approvals-queue.controller";
import { ApprovalsQueueService } from "./approvals-queue.service";
import { MemberInviteService } from "./member-invite.service";
import { ObservabilityController } from "./observability/observability.controller";
import { ObservabilityService } from "./observability/observability.service";
import { EnvironmentInventoryController } from "./environment-inventory.controller";
import { EnvironmentInventoryService } from "./environment-inventory.service";
import { QuotaPoliciesController } from "./quota-policies.controller";
import { ConsumerAccessController } from "./consumer-access.controller";
import { PaymentsRuntimeClient } from "./payments-runtime.client";
import { FeatureAppliers } from "./features/feature-appliers";
import { FeatureRequestService } from "./features/feature-request.service";
import { FeatureRequestsController } from "./features/feature-requests.controller";
import { PlatformOperatorsController } from "./platform-operators.controller";
import { PlatformOperatorsService } from "./platform-operators.service";
import { PlatformMailService } from "./platform-mail.service";
import { FeatureNotifications } from "./features/feature-notifications";

/**
 * Control plane v2: organization-owned projects, environment-bound applications, explicit
 * grants, application credentials and console roles. See
 * docs/superpowers/specs/2026-11-14-control-plane-rebuild-design.md.
 * ApplicationAccessService is the public entry point for the request path.
 */
@Module({
  imports: [DatabaseModule, AuthModule, ApprovalsModule],
  controllers: [
    ConsolePeopleController,
    ConsoleProjectsController,
    ConsolePlansController,
    ConsoleLiveEnvironmentController,
    ConsoleConfigurationController,
    ConsolePublishedApisController,
    ConsoleApplicationsController,
    OrganizationAdminController,
    ApprovalsQueueController,
    PaymentsMerchantController,
    PayoutsConsoleController,
    PayoutPausesController,
    WhoAmIController,
    ObservabilityController,
    EnvironmentInventoryController,
    QuotaPoliciesController,
    ConsumerAccessController,
    TestRecipientsController,
    FeatureRequestsController,
    PlatformOperatorsController,
  ],
  providers: [
    ControlPlaneAdminService,
    ApplicationAccessService,
    RuntimeContextSigner,
    ConsoleRuntimeContextService,
    ConsoleAccessService,
    OrganizationPeopleService,
    ConsoleActorGuard,
    QuotaService,
    LiveEnvironmentService,
    CapabilityConfigurationService,
    PublishedApiService,
    WorkloadTokenVerifier,
    WorkloadBindingService,
    TestRecipientsService,
    OrganizationAdminService,
    ApprovalsQueueService,
    MemberInviteService,
    ObservabilityService,
    EnvironmentInventoryService,
    PaymentsRuntimeClient,
    FeatureAppliers,
    FeatureRequestService,
    PlatformOperatorsService,
    PlatformMailService,
    FeatureNotifications,
    FeatureGatedChange,
    CapabilityConfigurationUseCase,
  ],
  exports: [ApplicationAccessService, ConsoleAccessService, ConsoleActorGuard, AuthModule],
})
export class ControlPlaneModule {}
