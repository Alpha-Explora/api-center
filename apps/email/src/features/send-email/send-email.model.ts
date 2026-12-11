/** The most recipients one send may name; the email provider refuses more (Resend accepts 50 per message). */
export const MAX_EMAIL_RECIPIENTS = 50;
/** One address: a local part, `@`, and a domain with a dot. No spaces, and at most 320 characters. */
const EMAIL_ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export class EmailRecipients {
  private readonly recipients: string[];

  constructor(to: unknown) {
    if (!to) {
      throw new Error('Recipient (to) is required');
    }
    const rawList = Array.isArray(to) ? to : [to];
    if (rawList.length > MAX_EMAIL_RECIPIENTS) {
      throw new Error(`An email may have at most ${MAX_EMAIL_RECIPIENTS} recipients`);
    }
    const extracted = rawList.map((r) => (typeof r === 'string' ? r.trim() : (r as { email: string })?.email?.trim()));
    if (extracted.length === 0 || extracted.some((r) => typeof r !== 'string' || r.length > 320 || !EMAIL_ADDRESS.test(r))) {
      throw new Error('Invalid email recipient provided');
    }
    this.recipients = extracted;
  }

  getRecipients(): string[] {
    return this.recipients;
  }
}

export class EmailSubject {
  private readonly subject: string;

  constructor(rawSubject: unknown) {
    if (!rawSubject || typeof rawSubject !== 'string' || !rawSubject.trim()) {
      throw new Error('Email subject is required');
    }
    this.subject = rawSubject.trim();
  }

  getValue(): string {
    return this.subject;
  }
}
