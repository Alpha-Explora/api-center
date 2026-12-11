// The payout store's contract: the records it keeps, the PayoutStore interface both implementations
// satisfy, and the pure helpers they share (cursors, ids, the events a state change queues).

import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PayMongoError } from '../../shared/payment-errors';
import type { PaymentContext } from '../../shared/payment-owner-store';
import type { PayoutDestination } from './money-mover';
import type { PayeeVerification } from './payee-verification';
import {
  PayoutStateError,
  refundEffect,
  refundShare,
  type AllocationStatus,
  type Centavos,
  type ComposedPayout,
  type PayoutEvent,
  type PayoutStatus,
  type PoolEntry,
} from './payout-ledger';
import { type PayoutPolicy, type PayoutTrigger, type PoolSummary } from './payout-policy';

export type Environment = 'test' | 'live';

/** Who a payout request acts for. The signed context calls the organization `tribeId`; payouts do not. */
export type PayoutContext = { organizationId: string; projectId: string; consumerServiceId: string; environment: Environment };

export function payoutContext(context: PaymentContext): PayoutContext {
  return {
    organizationId: context.tribeId,
    projectId: context.projectId,
    consumerServiceId: context.consumerServiceId,
    environment: context.environment,
  };
}

export type Payee = {
  id: string;
  projectId: string;
  externalRef: string;
  legalName: string;
  status: 'active' | 'suspended';
  destination: PayoutDestination | null;
  destinationHoldUntil: string | null;
  verification: PayeeVerification | null;
  createdAt: string;
};

export type AllocationRecord = {
  id: string;
  payeeId: string;
  projectId: string;
  merchantAccountId: string;
  resourceType: 'intent' | 'checkout' | 'payment_link';
  resourceId: string;
  referenceId: string;
  template: boolean;
  paymentId: string | null;
  amount: Centavos;
  grossAmount: Centavos;
  status: AllocationStatus;
  payoutId: string | null;
  createdAt: string;
};

export type NewAllocation = Omit<AllocationRecord, 'id' | 'projectId' | 'payoutId' | 'createdAt'> & { createdAt?: string };

export type PayoutRecord = {
  id: string;
  payeeId: string;
  projectId: string;
  merchantAccountId: string;
  gross: Centavos;
  fee: Centavos;
  net: Centavos;
  trigger: PayoutTrigger['kind'];
  status: PayoutStatus;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PayoutStoreEvent = {
  eventType: 'payment.allocation.held' | 'payment.payout.paid' | 'payment.payout.failed' | 'payee.onboarding.updated';
  aggregateType: 'allocation' | 'payout' | 'payee_onboarding';
  aggregateId: string;
  aggregateVersion?: number;
  organizationId: string;
  projectId: string;
  consumerServiceId: string;
  referenceId: string;
  payload: Record<string, unknown>;
};

export type OpenAttempt = {
  payoutId: string;
  merchantAccountId: string;
  referenceNumber: string;
  transferId: string | null;
  status: 'submitting' | 'pending' | 'unknown';
  submittedAt: string;
};

export type OutcomeDetail = Partial<{ transferId: string; providerStatus: 'pending' | 'succeeded' | 'failed'; fee: Centavos;
  failureCode: string; note: string; actor: string }>;

/** `remainingDailyCap` is set for a cash-out: what is left of the payee's daily cap, read under the payee lock. */
export type ComposeFn = (pool: { allocations: PoolEntry[]; adjustments: PoolEntry[] }, limits: { remainingDailyCap?: Centavos })
  => ComposedPayout | { skip: string };

export type CreatePayoutInput = {
  payeeId: string;
  merchantAccountId: string;
  trigger: PayoutTrigger['kind'];
  compose: ComposeFn;
  /** For a cash-out: the payee's daily cap, checked against today's cash-outs inside the payee lock. */
  dailyCap?: Centavos;
};

export type PageQuery = { cursor?: string; limit?: number };
export type Page<T> = { records: T[]; nextCursor?: string };
export type Earnings = { awaitingPayment: Centavos; held: Centavos; settling: Centavos; available: Centavos; inFlight: Centavos; paidThisWeek: Centavos };

export const IN_FLIGHT: PayoutStatus[] = ['draft', 'submitting', 'pending', 'unknown', 'needs_review'];

export function encodeCursor(record: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([record.createdAt, record.id])).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { createdAt: string; id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const [createdAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof createdAt === 'string' && typeof id === 'string' && !Number.isNaN(Date.parse(createdAt))) return { createdAt, id };
  } catch {
    // Reported below.
  }
  throw new PayMongoError('cursor is invalid', 400, 'INVALID_CURSOR');
}

export function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(Math.trunc(limit ?? 25), 1), 100);
}

/** Newest first, after the cursor. */
export function pageOf<T extends { createdAt: string; id: string }>(rows: T[], query: PageQuery): Page<T> {
  const after = decodeCursor(query.cursor);
  const limit = pageLimit(query.limit);
  const sorted = [...rows].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
    .filter((row) => !after || row.createdAt < after.createdAt || (row.createdAt === after.createdAt && row.id < after.id));
  const records = sorted.slice(0, limit);
  return { records, ...(sorted.length > limit ? { nextCursor: encodeCursor(records[records.length - 1]) } : {}) };
}

export function paged<T extends { createdAt: string; id: string }>(rows: T[], limit: number): Page<T> {
  const records = rows.slice(0, limit);
  return { records, ...(rows.length > limit ? { nextCursor: encodeCursor(records[records.length - 1]) } : {}) };
}

export function invalidAllocationState(error: unknown): never {
  if (error instanceof PayoutStateError) {
    throw new PayMongoError(`An allocation that is ${error.from} cannot be ${error.event === 'release' ? 'released' : 'cancelled'}`,
      409, 'INVALID_ALLOCATION_STATE');
  }
  throw error;
}

/** A succeeded refund of a payment, as the payout ledger sees it. */
export type RefundFact = { paymentId: string; refundId: string; refunded: Centavos };

export interface PayoutStore {
  upsertPayee(context: PayoutContext, input: { externalRef: string; legalName: string }): Promise<{ payee: Payee; created: boolean }>;
  getPayee(environment: Environment, projectId: string, payeeId: string, organizationId?: string): Promise<Payee | null>;
  findPayees(environment: Environment, projectId: string, payeeIds: string[]): Promise<Payee[]>;
  /**
   * Holds the allocations of a resource that was just paid (copying a payment link's templates per
   * payment) and queues one allocation.held event each. Idempotent. `client` joins the webhook's transaction.
   */
  holdForPayment(environment: Environment, resource: { type: AllocationRecord['resourceType']; id: string }, paymentId: string,
    client?: PoolClient): Promise<AllocationRecord[]>;
  /** Cancels or claws back the shares of a refunded payment. Idempotent per refund. */
  applyRefund(environment: Environment, refund: RefundFact, client?: PoolClient): Promise<void>;
  setPayeeDestination(environment: Environment, projectId: string, payeeId: string, destination: PayoutDestination, now: Date): Promise<Payee | null>;
  recordPayeeVerification(environment: Environment, projectId: string, payeeId: string, verification: PayeeVerification): Promise<Payee | null>;
  /**
   * Stores each share once: a payee has at most one share per intent or checkout, and one template per
   * payment link. Repeating the call (a retried create) stores nothing new and returns the stored shares.
   */
  insertAllocations(context: PayoutContext, rows: NewAllocation[]): Promise<AllocationRecord[]>;
  getSettings(environment: Environment, projectId: string): Promise<PayoutPolicy>;
  poolSummaries(environment: Environment, merchantAccountId: string, payeeId?: string): Promise<Array<PoolSummary & { payeeId: string; projectId: string }>>;
  cashedOutToday(environment: Environment, payeeId: string, now: Date): Promise<Centavos>;
  /** Pools a payee's released shares into a draft payout. Checks the destination hold and the daily cap under the payee lock. */
  createPayout(environment: Environment, input: CreatePayoutInput): Promise<PayoutRecord | { skipped: string }>;
  /** The destination stored on the payout when it was created; a payout is always sent there. */
  payoutDestination(environment: Environment, payoutId: string): Promise<PayoutDestination>;
  /** Draft payouts created before `before` that were never submitted. */
  staleDrafts(environment: Environment, before: Date): Promise<string[]>;
  beginAttempt(environment: Environment, payoutId: string): Promise<{ referenceNumber: string; callbackToken: string }>;
  recordOutcome(environment: Environment, payoutId: string, event: PayoutEvent, detail?: OutcomeDetail): Promise<PayoutRecord>;
  /** Attempts whose outcome is still open. With `payoutId`, only that payout's. */
  openAttempts(environment: Environment, now: Date, payoutId?: string): Promise<OpenAttempt[]>;
  attemptByCallbackToken(token: string): Promise<{ environment: Environment; payoutId: string } | null>;
  listPayees(environment: Environment, projectId: string, query: PageQuery): Promise<Page<Payee>>;
  /** Releases or cancels a project's allocation; 404 for another project's, 409 for an illegal change. */
  changeAllocation(environment: Environment, projectId: string, allocationId: string, event: 'release' | 'cancel'): Promise<AllocationRecord>;
  earnings(environment: Environment, payeeId: string, now: Date): Promise<Earnings>;
  listPayouts(environment: Environment, projectId: string, query: PageQuery & { payeeId?: string; status?: PayoutStatus }): Promise<Page<PayoutRecord>>;
  getPayout(environment: Environment, projectId: string, payoutId: string): Promise<PayoutRecord | null>;
  saveSettings(environment: Environment, projectId: string, policy: PayoutPolicy, actor: string): Promise<PayoutPolicy>;
  payoutCounts(environment: Environment, projectId: string): Promise<Record<PayoutStatus, number>>;
}

export const PAYOUT_STATUSES: PayoutStatus[] = ['draft', 'submitting', 'pending', 'unknown', 'paid', 'failed', 'needs_review'];

export function emptyCounts(): Record<PayoutStatus, number> {
  return Object.fromEntries(PAYOUT_STATUSES.map((status) => [status, 0])) as Record<PayoutStatus, number>;
}

/** A submitting payout whose outcome was never recorded (the process died mid-call) is unknown after this long. */
export const SUBMITTING_GRACE_MS = 2 * 60 * 1000;

export function newId(prefix: 'pye' | 'pal' | 'padj' | 'po' | 'pta'): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** PayMongo keeps only alphanumerics in a reference, so the payout id maps to its uppercase hex part. */
export function referenceNumberFor(payoutId: string): string {
  return payoutId.replace(/^po_/, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function heldEvent(allocation: AllocationRecord, owner: { organizationId: string; consumerServiceId: string }, now: string): PayoutStoreEvent {
  return {
    eventType: 'payment.allocation.held',
    aggregateType: 'allocation',
    aggregateId: allocation.id,
    organizationId: owner.organizationId,
    projectId: allocation.projectId,
    consumerServiceId: owner.consumerServiceId,
    referenceId: allocation.referenceId,
    payload: {
      status: 'held',
      allocationId: allocation.id,
      payeeId: allocation.payeeId,
      paymentId: allocation.paymentId,
      amount: allocation.amount,
      currency: 'PHP',
      occurredAt: now,
    },
  };
}

/**
 * What a refund does to one share: a full refund cancels a share that has not left; anything else
 * (a partial refund, or a share already pooled or paid) becomes a clawback against later earnings.
 */
export function refundAction(allocation: Pick<AllocationRecord, 'status' | 'amount' | 'grossAmount'>, refunded: Centavos):
  { kind: 'cancel' } | { kind: 'clawback'; amount: Centavos } | { kind: 'none' } {
  const effect = refundEffect(allocation.status);
  if (effect === 'none') return { kind: 'none' };
  if (effect === 'cancel' && refunded >= allocation.grossAmount) return { kind: 'cancel' };
  const share = refundShare(allocation.amount, allocation.grossAmount, refunded);
  return share > 0 ? { kind: 'clawback', amount: share } : { kind: 'none' };
}

export function payoutEvent(record: PayoutRecord, payee: { externalRef: string }, owner: { organizationId: string; consumerServiceId: string },
  status: 'paid' | 'failed', failureCode: string | null, now: string): PayoutStoreEvent {
  return {
    eventType: status === 'paid' ? 'payment.payout.paid' : 'payment.payout.failed',
    aggregateType: 'payout',
    aggregateId: record.id,
    organizationId: owner.organizationId,
    projectId: record.projectId,
    consumerServiceId: owner.consumerServiceId,
    referenceId: payee.externalRef,
    payload: {
      status,
      payoutId: record.id,
      payeeId: record.payeeId,
      net: record.net,
      fee: record.fee,
      currency: 'PHP',
      trigger: record.trigger,
      ...(status === 'failed' && failureCode ? { failureCode } : {}),
      occurredAt: now,
    },
  };
}

export const DESTINATION_HOLD_MS = 24 * 60 * 60 * 1000;

export function sameDestination(left: PayoutDestination | null, right: PayoutDestination | null): boolean {
  return JSON.stringify(normalizeDestination(left)) === JSON.stringify(normalizeDestination(right));
}

export function normalizeDestination(destination: PayoutDestination | null) {
  if (!destination) return null;
  return destination.type === 'instapay'
    ? { type: destination.type, bic: destination.bic, accountNumber: destination.accountNumber, accountName: destination.accountName }
    : { type: destination.type, accountNumber: destination.accountNumber, accountName: destination.accountName };
}
