import { readRuntimeApplicationContext } from '@apicenter/runtime';
import { PayMongoError } from './payment-errors';
import type { PaymentContext } from './payment-owner-store';

export const PAYMENTS_RUNTIME_AUDIENCE = 'apicenter-runtime:payments';

type HeaderSource = { get(name: string): string | undefined };

export interface PaymentContextOptions {
  production: boolean;
  contextKeys?: Map<string, unknown>;
  now?: number;
  requireSigned?: boolean;
}

export function readPaymentContext(req: HeaderSource, options: PaymentContextOptions): PaymentContext {
  let signed;
  try {
    signed = readRuntimeApplicationContext(req, {
      runtimeAudience: PAYMENTS_RUNTIME_AUDIENCE,
      ...(options.contextKeys ? { contextKeys: options.contextKeys } : {}),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  } catch {
    throw new PayMongoError('The payment request context could not be verified', 401, 'UNAUTHORIZED');
  }
  if (signed) {
    return {
      tribeId: signed.ownerGroupId,
      projectId: signed.ownerProjectId,
      consumerServiceId: signed.applicationId,
      environment: signed.environmentKind,
    };
  }
  if (options.production || options.requireSigned) {
    throw new PayMongoError('A signed payment request context is required', 401, 'UNAUTHORIZED');
  }
  return headerContext(req);
}

function headerContext(req: HeaderSource): PaymentContext {
  const tribeId = req.get('X-APICenter-Owner-Tribe-ID');
  const projectId = req.get('X-APICenter-Project-ID');
  const consumerServiceId = req.get('X-APICenter-Consumer-Service-ID');
  const environment = req.get('X-APICenter-Environment');
  if (!tribeId || !projectId || !consumerServiceId || (environment !== 'test' && environment !== 'live')) {
    throw new PayMongoError('Trusted payment context is required', 401, 'UNAUTHORIZED');
  }
  return { tribeId, projectId, consumerServiceId, environment };
}
