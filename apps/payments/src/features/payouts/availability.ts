import type { PausableFeature } from './feature-pauses';
import type { Environment } from './payout-store';

export type FeatureAvailability = {
  available: boolean;
  reason: 'wallet_not_configured' | 'not_enabled' | 'test_only' | 'paused' | 'provider_unavailable' | null;
};

export type PayoutAvailability = {
  transfers: FeatureAvailability;
  linkedAccounts: FeatureAvailability;
  payeeWallets: FeatureAvailability;
};

const AVAILABLE: FeatureAvailability = { available: true, reason: null };

export async function payoutAvailability(input: {
  environment: Environment;
  walletConfigured: boolean;
  transfersEnabled: boolean;
  linkedAccountsEnabled: () => Promise<boolean>;
  payeeWalletsEnabled: boolean;
  payeeWalletsSupported?: boolean;
  paused?: ReadonlySet<PausableFeature>;
}): Promise<PayoutAvailability> {
  const paused: FeatureAvailability = { available: false, reason: 'paused' };
  const disabled: FeatureAvailability = { available: false, reason: 'not_enabled' };
  const transfers: FeatureAvailability = input.paused?.has('payouts_sending') ? paused : !input.transfersEnabled
    ? disabled
    : !input.walletConfigured ? { available: false, reason: 'wallet_not_configured' } : AVAILABLE;
  return {
    transfers,
    linkedAccounts: input.paused?.has('merchant_account') ? paused : await input.linkedAccountsEnabled() ? AVAILABLE : disabled,
    payeeWallets: input.environment !== 'test' ? { available: false, reason: 'test_only' }
      : input.paused?.has('payee_wallets') ? paused
        : input.payeeWalletsSupported === false ? { available: false, reason: 'provider_unavailable' }
          : input.payeeWalletsEnabled ? AVAILABLE : disabled,
  };
}
