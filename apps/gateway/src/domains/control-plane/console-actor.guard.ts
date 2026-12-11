import { CanActivate, ExecutionContext, Injectable, Optional } from "@nestjs/common";
import { ScopedAdminGuard } from "@auth/guards/scoped-admin.guard";
import { ConfigService } from "@config/config.service";
import { UnauthorizedError } from "@shared/errors";
import type { AuthenticatedRequest } from "../../types";
import type { ConsoleActor } from "./console-access.policy";
import { PlatformOperatorsService } from "./platform-operators.service";
import { loadConsoleSessionKeys, verifyConsoleSession, type ConsoleSessionKeys } from "./console-session.verifier";

export const CONSOLE_USER_SESSION_HEADER = "x-apicenter-user-session";
const RETIRED_USER_TOKEN_HEADER = "x-apicenter-user-token";

export interface ConsoleRequest extends AuthenticatedRequest {
  consoleActor?: ConsoleActor;
}

@Injectable()
export class ConsoleActorGuard implements CanActivate {
  private readonly sessionKeys: ConsoleSessionKeys;

  constructor(
    private readonly platformGuard: ScopedAdminGuard,
    private readonly config: ConfigService,
    @Optional() private readonly operators?: PlatformOperatorsService,
  ) {
    this.sessionKeys = loadConsoleSessionKeys(process.env.MANAGEMENT_SESSION_PUBLIC_KEYS);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.platformGuard.canActivate(context);
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    if (request.headers[RETIRED_USER_TOKEN_HEADER] !== undefined) {
      throw new UnauthorizedError("Console user tokens are no longer accepted; sign in to the console again");
    }
    const userSession = request.headers[CONSOLE_USER_SESSION_HEADER];

    if (typeof userSession === "string" && userSession) {
      const user = verifyConsoleSession(userSession, this.sessionKeys);
      request.consoleActor = {
        kind: "member",
        email: user.email,
        subject: user.subject,
        platformAdmin: this.operators ? await this.operators.isOperator(user.email) : this.config.platformAdminEmails.includes(user.email),
        ...(user.name ? { name: user.name } : {}),
      };
    } else {
      request.consoleActor = { kind: "platform", id: "platform" };
    }
    return true;
  }
}

export function actorLabel(actor: ConsoleActor, onBehalfOf?: string): string {
  if (actor.kind === "member") return actor.email;
  return onBehalfOf ? `${actor.id}:${onBehalfOf}` : actor.id;
}
