import { HttpException, HttpStatus } from "@nestjs/common";

export class AppError extends HttpException {
  public readonly code: string;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    isOperational = true,
    details?: Record<string, unknown>,
  ) {
    super({ message, code, ...(details ? { details } : {}) }, statusCode);
    this.code = code;
    this.isOperational = isOperational;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ValidationError extends AppError {
  constructor(message = "Validation failed") {
    super(message, HttpStatus.BAD_REQUEST, "VALIDATION_ERROR");
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super(message, HttpStatus.UNAUTHORIZED, "UNAUTHORIZED");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(message, HttpStatus.FORBIDDEN, "FORBIDDEN");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(message, HttpStatus.NOT_FOUND, "NOT_FOUND");
  }
}

export class ConflictError extends AppError {
  constructor(message = "Conflict") {
    super(message, HttpStatus.CONFLICT, "CONFLICT");
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "Payload too large") {
    super(message, HttpStatus.PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE");
  }
}

export class RateLimitError extends AppError {
  constructor(message = "Too many requests") {
    super(message, HttpStatus.TOO_MANY_REQUESTS, "RATE_LIMITED");
  }
}

export class BadGatewayError extends AppError {
  constructor(message = "Upstream service unavailable") {
    super(message, HttpStatus.BAD_GATEWAY, "BAD_GATEWAY");
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = "Service temporarily unavailable") {
    super(message, HttpStatus.SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE");
  }
}
