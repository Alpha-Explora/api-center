export type ProviderErrorDetail = { status: number; code?: string; message?: string; body?: unknown };

export class PayMongoError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: Record<string, unknown> | undefined;
  public providerStatus?: number;
  public provider?: ProviderErrorDetail;

  constructor(message: string, statusCode = 502, code = 'PROVIDER_ERROR', details?: Record<string, unknown>) {
    super(message);
    this.name = 'PayMongoError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
