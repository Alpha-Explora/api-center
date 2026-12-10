import { Injectable, NestMiddleware } from "@nestjs/common";
import { Request, Response, NextFunction } from "express";
import { LoggerService } from "../logger.service";

const MAX_REQUEST_BYTES = 5 * 1024 * 1024;

@Injectable()
export class SecurityMiddleware implements NestMiddleware {
  constructor(private readonly logger: LoggerService) {}

  use(req: Request, res: Response, next: NextFunction) {
    const contentLength = parseInt(req.headers["content-length"] || "0", 10);
    if (contentLength > MAX_REQUEST_BYTES) {
      this.logger.warn(
        `Payload too large: ${contentLength} bytes from ${req.ip}`,
        "SecurityMiddleware",
      );
      res.status(413).json({
        success: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request payload exceeds 5 MB limit",
        },
      });
      return;
    }

    res.removeHeader("X-Powered-By");
    res.removeHeader("Server");

    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    res.setHeader("Vary", "Origin, Accept-Encoding");

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");

    next();
  }
}
