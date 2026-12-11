import type { SharedServiceCaller } from '@apicenter/runtime';
import type { EmailRecord } from './email-store';

export interface EmailRepositoryInterface {
  save(record: EmailRecord, owner: SharedServiceCaller): Promise<EmailRecord>;
  findById(messageId: string, owner: SharedServiceCaller): Promise<EmailRecord | null>;
  getProjectSender(projectId: string, environment: ProjectEmailSender['environment']): Promise<ProjectEmailSender | null>;
  setProjectSender(sender: ProjectEmailSender): Promise<ProjectEmailSender>;
  sendWithinDailyLimit(
    owner: SharedServiceCaller,
    message: EmailSendReservation,
    send: (fromAddress: string) => Promise<string | undefined>,
  ): Promise<EmailRecord>;
  applyDeliveryEvent(event: EmailDeliveryEvent): Promise<{ duplicate: boolean }>;
}

export interface EmailSendReservation {
  requestedFrom: string | undefined;
  defaultFrom: string;
  defaultDailyLimit: number;
  provider: string;
  recipients: string[];
}

export interface ProjectEmailSender {
  projectId: string;
  environment: 'test' | 'live';
  fromAddress: string;
  dailyLimit: number | null;
}

export interface EmailDeliveryEvent {
  providerEventId: string;
  provider: string;
  providerMessageId: string;
  status: 'sent' | 'delivered' | 'delivery_delayed' | 'bounced' | 'complained' | 'failed' | 'suppressed' | 'opened' | 'clicked';
  payload: unknown;
}
