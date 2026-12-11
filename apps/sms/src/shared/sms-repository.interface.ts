import type { SharedServiceCaller } from '@apicenter/runtime';
import type { SmsRecord } from './sms-store';
import type { ProjectSmsSender, ProjectSmsSenderUpdate } from './project-sender';

export interface SmsRepositoryInterface {
  save(record: SmsRecord, owner: SharedServiceCaller, sent?: ProviderMessage): Promise<SmsRecord>;
  findById(messageId: string, owner: SharedServiceCaller): Promise<SmsRecord | null>;
  applyDeliveryEvent(event: SmsDeliveryEvent): Promise<{ duplicate: boolean }>;
  getProjectSender(projectId: string, environment: ProjectSmsSender['environment']): Promise<ProjectSmsSender | null>;
  setProjectSender(sender: ProjectSmsSenderUpdate): Promise<ProjectSmsSender>;
  reserveDailySend?(owner: SharedServiceCaller, limit: number, now?: Date): Promise<boolean>;
}

export interface ProviderMessage {
  provider: string;
  id: string;
}

export interface SmsDeliveryEvent {
  providerEventId: string;
  provider: string;
  providerMessageId: string;
  status: 'accepted' | 'scheduled' | 'queued' | 'sending' | 'sent' | 'delivered' | 'undelivered' | 'failed' | 'read' | 'canceled';
  payload: unknown;
}
