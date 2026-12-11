import { ExecutionContext, Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
import type { Request } from "express";
import { isHealthCheckPath } from "../health-path";

const APPLICATION_KEY_PREFIX = /^Bearer\s+(ak_(?:test|live)_[a-z0-9]{16})_/;

@Injectable()
export class CallerThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    if (isHealthCheckPath(req.originalUrl ?? req.url ?? req.path)) return true;
    return super.canActivate(context);
  }

  protected async getTracker(req: Request): Promise<string> {
    const raw = req.headers?.authorization;
    const authorization = Array.isArray(raw) ? raw[0] : raw;
    const prefix = typeof authorization === "string" ? APPLICATION_KEY_PREFIX.exec(authorization)?.[1] : undefined;
    if (prefix) return `key:${prefix}`;
    return `ip:${req.ip ?? req.socket?.remoteAddress ?? "unknown"}`;
  }
}
