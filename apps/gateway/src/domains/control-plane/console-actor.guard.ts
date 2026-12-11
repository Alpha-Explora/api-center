import { CanActivate, ExecutionContext, Injectable, Optional } from "@nestjs/common";
import { OAuth2Client } from "google-auth-library";
import { ScopedAdminGuard } from "@auth/guards/scoped-admin.guard";
import { ConfigService } from "@config/config.service";
import { ServiceUnavailableError, UnauthorizedError } from "@shared/errors";
import type { AuthenticatedRequest } from "../../types";
import type { ConsoleActor } from "./console-access.policy";
import { PlatformOperatorsService } from "./platform-operators.service";
import { loadConsoleSessionKeys, verifyConsoleSession, type ConsoleSessionKeys } from "./console-session.verifier";

export const CONSOLE_USER_TOKEN_HEADER = "x-apicenter-user-token";
export const CONSOLE_USER_SESSION_HEADER = "x-apicenter-user-session";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

export interface VerifiedConsoleUser {
  email: string;
  subject: string;
  name?: string;
}

export type ConsoleUserVerifier = (token: string) => Promise<VerifiedConsoleUser>;

export interface ConsoleRequest extends AuthenticatedRequest {
  consoleActor?: ConsoleActor;
}

export function createGoogleConsoleUserVerifier(clientIds: string[], client = new OAuth2Client()): ConsoleUserVerifier {
  return async (token) => {
    if (clientIds.length === 0) {
      throw new ServiceUnavailableError("Console identity verification is not configured (MANAGEMENT_GOOGLE_CLIENT_IDS)");
    }
    let payload;
    try {
      payload = (await client.verifyIdToken({ idToken: token, audience: clientIds })).getPayload();
    } catch {
      throw new UnauthorizedError("The console user token is invalid or expired");
    }
    if (!payload?.sub || !payload.email || payload.email_verified !== true || !GOOGLE_ISSUERS.has(String(payload.iss))) {
      throw new UnauthorizedError("The console user token is not a verified Google identity");
    }
    const name = typeof payload.name === "string" ? payload.name.trim() : "";
    return { email: payload.email.trim().toLowerCase(), subject: payload.sub, ...(name ? { name } : {}) };
  };
}

@Injectable()
export class ConsoleActorGuard implements CanActivate {
  private readonly verifyUser: ConsoleUserVerifier;
  private readonly sessionKeys: ConsoleSessionKeys;

  constructor(
    private readonly platformGuard: ScopedAdminGuard,
    private readonly config: ConfigService,
    @Optional() verifier?: ConsoleUserVerifier,
    @Optional() private readonly operators?: PlatformOperatorsService,
  ) {
    this.sessionKeys = loadConsoleSessionKeys(process.env.MANAGEMENT_SESSION_PUBLIC_KEYS);
    const clientIds = (process.env.MANAGEMENT_GOOGLE_CLIENT_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    this.verifyUser = verifier ?? createGoogleConsoleUserVerifier(clientIds);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.platformGuard.canActivate(context);
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    const userSession = request.headers[CONSOLE_USER_SESSION_HEADER];
    const userToken = request.headers[CONSOLE_USER_TOKEN_HEADER];

    if ((typeof userSession === "string" && userSession) || (typeof userToken === "string" && userToken)) {
      const user =
        typeof userSession === "string" && userSession
          ? verifyConsoleSession(userSession, this.sessionKeys)
          : await this.verifyUser(userToken as string);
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
