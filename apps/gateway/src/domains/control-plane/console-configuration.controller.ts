// Console routes for a capability runtime's configuration in one project environment. The feature
// gates and the SMS/OTP shared delivery policy live in CapabilityConfigurationUseCase.

import { Body, Controller, Delete, Get, Param, Put, Req, UseGuards } from "@nestjs/common";
import { CapabilityConfigurationUseCase } from "./capability-configuration.use-case";
import { ConsoleAccessService } from "./console-access.service";
import { ConsoleActorGuard, type ConsoleRequest } from "./console-actor.guard";
import { ENV, authorizeEnvironment } from "./console-request";

const CONFIGURATION = `${ENV}/capabilities/:capability/configuration`;

@Controller("admin/control-plane")
@UseGuards(ConsoleActorGuard)
export class ConsoleConfigurationController {
  constructor(
    private readonly access: ConsoleAccessService,
    private readonly configuration: CapabilityConfigurationUseCase,
  ) {}

  @Get(CONFIGURATION)
  async readConfiguration(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.read");
    return { success: true, data: await this.configuration.read(scope, params.capability, actor) };
  }

  @Put(CONFIGURATION)
  async writeConfiguration(@Param() params: Record<string, string>, @Body() body: unknown, @Req() req: ConsoleRequest) {
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.configuration.write(scope, params.capability, body, actor) };
  }

  @Delete(CONFIGURATION)
  async deleteConfiguration(@Param() params: Record<string, string>, @Req() req: ConsoleRequest) {
    const { scope, actor } = await authorizeEnvironment(this.access, params, req, "environment.write");
    return { success: true, data: await this.configuration.remove(scope, params.capability, actor) };
  }
}
