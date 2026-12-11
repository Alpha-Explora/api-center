import type { SharedServiceCaller } from '@apicenter/runtime';
import { createEmailStore } from '../../shared/email-store';

export class GetEmailStatusService {
  constructor(private readonly store = createEmailStore()) {}

  async execute(messageId: string, owner: SharedServiceCaller) {
    const record = await this.store.findById(messageId, owner);
    if (!record) return record;
    const { provider: _provider, ...status } = record;
    return status;
  }
}
