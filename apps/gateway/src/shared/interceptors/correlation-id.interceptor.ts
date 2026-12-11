import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { Request, Response } from "express";
import crypto from "node:crypto";
import { trace } from "@opentelemetry/api";
import { AuthenticatedRequest } from "../../types";

@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();

    const id =
      (request.headers["x-correlation-id"] as string) || crypto.randomUUID();

    (request as AuthenticatedRequest).correlationId = id;

    response.setHeader("X-Correlation-ID", id);

    const activeSpan = trace.getActiveSpan();
    if (activeSpan) {
      activeSpan.setAttribute("correlation.id", id);
      activeSpan.setAttribute("http.route", request.path);
    }

    return next.handle();
  }
}
