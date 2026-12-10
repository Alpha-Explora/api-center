import type { SmsDeliverySettings } from '@apicenter/runtime';

export interface ProjectSmsSender extends SmsDeliverySettings {
  projectId: string;
  environment: 'test' | 'live';
  senderId: string | null;
}

export type ProjectSmsSenderUpdate = Omit<ProjectSmsSender, 'senderId'> & { senderId?: string | null };

const E164 = /^\+[1-9]\d{6,14}$/;
const ALPHANUMERIC_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/;

export function isValidSmsSenderId(value: string): boolean {
  return E164.test(value) || ALPHANUMERIC_SENDER.test(value);
}

export class SmsSenderNotApprovedError extends Error {
  readonly code = 'SENDER_NOT_APPROVED';
  constructor() { super('The requested SMS sender is not approved for this project.'); }
}

export function resolveSmsSender(
  requested: string | undefined,
  pinned: string | null | undefined,
  platformSender?: string,
): string | undefined {
  const asked = typeof requested === 'string' && requested.trim() ? requested.trim() : undefined;
  const approved = pinned || platformSender?.trim() || undefined;
  if (asked !== undefined && asked !== approved) throw new SmsSenderNotApprovedError();
  return pinned || asked;
}
