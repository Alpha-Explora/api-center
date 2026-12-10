import type { OtpVerifyRequest, OtpVerifyResponse } from '@alpha-explora/apicenter-contracts';
import type { SharedServiceCaller } from '@apicenter/runtime';
import { createOtpRepository } from '../../shared/otp-store';
import type { OtpRepositoryInterface } from '../../shared/otp-repository.interface';
import { hashOtpCode } from '../../shared/otp-hash';

/** Why a code did not verify. The route turns it into a 400 or 404 error, never a 200. */
export interface OtpVerifyFailure {
  verified: false;
  otpId: string;
  reason: string;
}

export class VerifyOtpService {
  constructor(private readonly store: OtpRepositoryInterface = createOtpRepository()) {}

  /** A verified code yields the public OtpVerifyResponse; anything else yields the reason the route answers with. */
  async execute(input: OtpVerifyRequest, owner: SharedServiceCaller): Promise<OtpVerifyResponse | OtpVerifyFailure> {
    const { otpId, code } = input;
    if (!otpId || !code) {
      return { verified: false, otpId: otpId || '', reason: 'INVALID_REQUEST' };
    }

    const record = await this.store.findById(otpId, owner);
    if (!record) {
      return { verified: false, otpId, reason: 'OTP_NOT_FOUND' };
    }

    if (input.recipient && input.recipient.trim().toLowerCase() !== record.target) {
      return { verified: false, otpId, reason: 'OTP_INVALID' };
    }
    const outcome = await this.store.consume(otpId, hashOtpCode(otpId, String(code)), owner);
    if (outcome !== 'VERIFIED') return { verified: false, otpId, reason: outcome };

    return {
      verified: true,
      otpId,
      target: record.target,
      channel: record.channel,
    };
  }
}
