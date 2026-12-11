// Sends payouts through PayMongo's transfer API. Every transfer is a batch of one
// (POST /v2/batch_transfers); PayMongo has no idempotency key for transfers, so any response that does
// not prove the transfer was refused is reported as unknown and settled later by lookup.

import { paymongoRequest } from '../../shared/paymongo-client';
import { PayMongoError } from '../../shared/payment-errors';
import { toTransferFailure } from '../../shared/provider-errors';
import type { MerchantAccount } from './merchant-accounts';
import {
  PAYMONGO_BIC,
  type LookupResult,
  type MoneyMover,
  type PayoutDestination,
  type SubmitResult,
  type TransferRequest,
} from './money-mover';
import type { Unchecked } from '../../shared/unchecked';

type ProviderTransfer = Record<string, Unchecked>;

/** The page size PayMongo allows, and how many pages a reference lookup reads at most. */
const LOOKUP_PAGE_SIZE = 100;
const LOOKUP_MAX_PAGES = 50;

export class PayMongoMoneyMover implements MoneyMover {
  async submit(request: TransferRequest): Promise<SubmitResult> {
    const wallet = request.account.wallet;
    if (!wallet) return { kind: 'rejected', code: 'wallet_not_configured', message: 'The payout wallet is not configured' };
    const transfer = {
      source_account: { number: wallet.number, name: wallet.name, bic: PAYMONGO_BIC },
      destination_account: destinationAccount(request.destination),
      amount: request.amount,
      currency: 'PHP',
      provider: request.destination.type === 'instapay' ? 'instapay' : 'paymongo',
      reference_number: request.referenceNumber,
      ...(request.callbackUrl ? { callback_url: request.callbackUrl } : {}),
      metadata: request.metadata,
    };
    try {
      const response = await paymongoRequest('/v2/batch_transfers', {
        method: 'POST', body: { transfers: [transfer] }, account: request.account,
      });
      const created = fields(fields(response?.data)?.transfers?.[0]);
      if (!created?.id) return { kind: 'unknown', reason: 'PayMongo accepted the batch without a transfer id' };
      return { kind: 'accepted', transferId: created.id, status: transferStatus(created.status), fee: amountOrNull(created.fee) };
    } catch (error) {
      if (!(error instanceof PayMongoError)) throw error;
      // 4xx means PayMongo refused the request, so nothing was sent; 429 too. Anything else may have been sent.
      // Classify by the provider's own HTTP status, not the neutral status APICenter returns to callers.
      const status = error.providerStatus ?? error.statusCode;
      if (status === 429) return { kind: 'rejected', code: 'rate_limited', message: error.message };
      // 408 (timed out) and 409 (conflict) do not prove the transfer was refused.
      if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
        return { kind: 'rejected', code: toTransferFailure(error.provider?.code ?? error.code) ?? 'rejected', message: error.message };
      }
      return { kind: 'unknown', reason: `${error.provider?.code ?? error.code}: ${error.provider?.message ?? error.message}` };
    }
  }

  async lookup(account: MerchantAccount, key: { transferId: string } | { referenceNumber: string; since: Date }): Promise<LookupResult> {
    if ('transferId' in key) {
      try {
        const response = await paymongoRequest(`/v2/transfers/${encodeURIComponent(key.transferId)}`, { account });
        return found(fields(response?.data));
      } catch (error) {
        if (error instanceof PayMongoError && (error.providerStatus ?? error.statusCode) === 404) return { found: false };
        throw error;
      }
    }
    // Batches are listed newest first. Page back until a batch older than `since`, so a busy wallet's
    // transfer is still found after it falls off the first page.
    let after: string | undefined;
    for (let page = 0; page < LOOKUP_MAX_PAGES; page += 1) {
      const query = `limit=${LOOKUP_PAGE_SIZE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const response = await paymongoRequest(`/v2/batch_transfers?${query}`, { account });
      const batches: ProviderTransfer[] = Array.isArray(response?.data) ? response.data : [];
      let reachedSince = false;
      for (const batch of batches) {
        const batchFields = fields(batch);
        for (const candidate of batchFields?.transfers ?? []) {
          const transfer = fields(candidate);
          if (transfer?.reference_number === key.referenceNumber) return found(transfer);
        }
        const createdAt = timestampOf(batchFields?.created_at);
        if (createdAt !== null && createdAt < key.since.getTime()) reachedSince = true;
      }
      const last = batches[batches.length - 1];
      if (reachedSince || response?.has_more !== true || typeof last?.id !== 'string') return { found: false };
      after = last.id;
    }
    console.warn(JSON.stringify({ type: 'apicenter_payout_lookup_truncated', merchantAccountId: account.id,
      referenceNumber: key.referenceNumber, pages: LOOKUP_MAX_PAGES }));
    return { found: false };
  }

  async availableBalance(account: MerchantAccount): Promise<number> {
    if (!account.wallet) throw new PayMongoError('The payout wallet is not configured', 409, 'WALLET_NOT_CONFIGURED');
    const response = await paymongoRequest('/v2/wallets/?fields=balance&fields=account', { account });
    const wallets: ProviderTransfer[] = Array.isArray(response?.data) ? response.data : [];
    const wallet = wallets.map(fields).find((candidate) => String(candidate?.account?.account_number) === account.wallet!.number);
    const available = amountOrNull(wallet?.balance?.available);
    if (available === null) throw new PayMongoError('The payout wallet was not found at the payment provider', 409, 'WALLET_NOT_FOUND');
    return available;
  }
}

function destinationAccount(destination: PayoutDestination) {
  return destination.type === 'instapay'
    ? { number: destination.accountNumber, name: destination.accountName, bic: destination.bic }
    : { number: destination.accountNumber, name: destination.accountName, bic: PAYMONGO_BIC };
}

/** PayMongo resources sometimes nest their fields under `attributes`. */
function fields(resource: ProviderTransfer | undefined): ProviderTransfer | undefined {
  if (!resource) return undefined;
  return resource.attributes ? { id: resource.id, ...resource.attributes } : resource;
}

function found(transfer: ProviderTransfer | undefined): LookupResult {
  if (!transfer?.id) return { found: false };
  return {
    found: true,
    transferId: transfer.id,
    status: transferStatus(transfer.status),
    fee: amountOrNull(transfer.fee),
    failureCode: toTransferFailure(transfer.error_code ?? transfer.failure_code ?? transfer.errors?.[0]?.code ?? null),
  };
}

/** A PayMongo timestamp (Unix seconds, or an ISO string) in milliseconds, or null when absent. */
function timestampOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function transferStatus(status: unknown): 'pending' | 'succeeded' | 'failed' {
  return status === 'succeeded' || status === 'failed' ? status : 'pending';
}

function amountOrNull(value: unknown): number | null {
  const amount = typeof value === 'string' ? Number(value) : value;
  return typeof amount === 'number' && Number.isSafeInteger(amount) ? amount : null;
}
