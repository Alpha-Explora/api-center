import type { SharedServiceCaller } from '@apicenter/runtime';
import type { OtpRecord } from './otp-store';
import type { OtpProjectSettings, OtpSettingsUpdate } from './project-settings';

export interface OtpRepositoryInterface {
  save(record: OtpRecord, owner: SharedServiceCaller): Promise<OtpRecord>;
  findById(otpId: string, owner: SharedServiceCaller): Promise<OtpRecord | null>;
  update(otpId: string, patch: Partial<OtpRecord>, owner: SharedServiceCaller): Promise<OtpRecord | null>;
  consume(otpId: string, codeHash: string, owner: SharedServiceCaller): Promise<string>;
  getProjectSettings(projectId: string, environment: OtpProjectSettings['environment']): Promise<OtpProjectSettings | null>;
  setProjectSettings(settings: OtpSettingsUpdate): Promise<OtpProjectSettings>;
  reserveDailySend?(owner: SharedServiceCaller, limit: number, now?: Date): Promise<boolean>;
}
