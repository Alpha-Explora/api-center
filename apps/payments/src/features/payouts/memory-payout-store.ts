// The in-memory payout store: mock mode and unit tests. It implements the same contract as the Postgres
// store (postgres-payout-store.ts), with the same ledger transition tables; tests/db/payout-store.db-spec.ts
// checks the Postgres side against the same behaviors.

import { randomBytes } from 'node:crypto';
import { PayMongoError } from '../../shared/payment-errors';
import type { PayoutDestination } from './money-mover';
import type { PayeeVerification } from './payee-verification';
import {
  transitionAllocation,
  transitionPayout,
  type AllocationEvent,
  type AllocationStatus,
  type Centavos,
  type PayoutEvent,
  type PayoutStatus,
} from './payout-ledger';
import { DEFAULT_PAYOUT_POLICY, manilaDay, manilaWeekStart, settlementCutoff, type PayoutPolicy } from './payout-policy';
import {
  DESTINATION_HOLD_MS,
  IN_FLIGHT,
  SUBMITTING_GRACE_MS,
  emptyCounts,
  heldEvent,
  invalidAllocationState,
  newId,
  normalizeDestination,
  pageOf,
  payoutEvent,
  referenceNumberFor,
  refundAction,
  sameDestination,
  type AllocationRecord,
  type CreatePayoutInput,
  type Environment,
  type NewAllocation,
  type OpenAttempt,
  type OutcomeDetail,
  type PageQuery,
  type Payee,
  type PayoutContext,
  type PayoutRecord,
  type PayoutStore,
  type PayoutStoreEvent,
  type RefundFact,
} from './payout-store-model';


type MemoryPayee = Payee & { environment: Environment; organizationId: string; consumerServiceId: string };
type MemoryAllocation = AllocationRecord & { environment: Environment; organizationId: string; consumerServiceId: string; heldAt?: string };
type MemoryAdjustment = { id: string; environment: Environment; projectId: string; merchantAccountId: string; payeeId: string;
  amount: Centavos; reason: 'clawback' | 'manual'; sourceAllocationId: string | null; sourceRefundId: string | null;
  payoutId: string | null; voidedAt: string | null; createdAt: string };
type MemoryPayout = PayoutRecord & { environment: Environment; organizationId: string; consumerServiceId: string;
  destination: PayoutDestination; resolutionNote: string | null; resolvedBy: string | null };
type MemoryAttempt = { id: string; environment: Environment; payoutId: string; referenceNumber: string; callbackToken: string;
  transferId: string | null; providerStatus: 'pending' | 'succeeded' | 'failed' | null; fee: Centavos | null;
  failureCode: string | null; submittedAt: string };

export class MemoryPayoutStore implements PayoutStore {
  readonly payees = new Map<string, MemoryPayee>();
  readonly allocations = new Map<string, MemoryAllocation>();
  readonly adjustments = new Map<string, MemoryAdjustment>();
  readonly payouts = new Map<string, MemoryPayout>();
  readonly attempts = new Map<string, MemoryAttempt>();
  readonly settings = new Map<string, PayoutPolicy>();
  readonly events: PayoutStoreEvent[] = [];
  private readonly eventKeys = new Set<string>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  queue(event: PayoutStoreEvent): void {
    const key = `${event.eventType}:${event.aggregateId}`;
    if (this.eventKeys.has(key)) return;
    this.eventKeys.add(key);
    this.events.push(event);
  }

  async upsertPayee(context: PayoutContext, input: { externalRef: string; legalName: string }) {
    const existing = [...this.payees.values()].find((payee) => payee.environment === context.environment
      && payee.projectId === context.projectId && payee.externalRef === input.externalRef);
    if (existing) return { payee: publicPayee(existing), created: false };
    const payee: MemoryPayee = {
      id: newId('pye'), environment: context.environment, organizationId: context.organizationId, projectId: context.projectId,
      consumerServiceId: context.consumerServiceId, externalRef: input.externalRef, legalName: input.legalName, status: 'active',
      destination: null, destinationHoldUntil: null, verification: null, createdAt: this.clock().toISOString(),
    };
    this.payees.set(payee.id, payee);
    return { payee: publicPayee(payee), created: true };
  }

  async getPayee(environment: Environment, projectId: string, payeeId: string, organizationId?: string) {
    const payee = this.payees.get(payeeId);
    return payee && payee.environment === environment && payee.projectId === projectId
      && (organizationId === undefined || payee.organizationId === organizationId) ? publicPayee(payee) : null;
  }

  async findPayees(environment: Environment, projectId: string, payeeIds: string[]) {
    return payeeIds.map((id) => this.payees.get(id))
      .filter((payee): payee is MemoryPayee => Boolean(payee && payee.environment === environment && payee.projectId === projectId))
      .map(publicPayee);
  }

  async holdForPayment(environment: Environment, resource: { type: AllocationRecord['resourceType']; id: string }, paymentId: string) {
    const now = this.clock().toISOString();
    const held: AllocationRecord[] = [];
    const matching = [...this.allocations.values()].filter((entry) => entry.environment === environment
      && entry.resourceType === resource.type && entry.resourceId === resource.id);
    if (resource.type === 'payment_link') {
      for (const template of matching.filter((entry) => entry.template)) {
        if (matching.some((entry) => !entry.template && entry.paymentId === paymentId && entry.payeeId === template.payeeId)) continue;
        const copy: MemoryAllocation = { ...template, id: newId('pal'), template: false, paymentId, status: 'held', payoutId: null,
          createdAt: now, heldAt: now };
        this.allocations.set(copy.id, copy);
        held.push(publicAllocation(copy));
        this.queue(heldEvent(publicAllocation(copy), copy, now));
      }
      return held;
    }
    for (const allocation of matching) {
      if (allocation.status !== 'awaiting_payment' || allocation.paymentId !== null) continue;
      allocation.status = transitionAllocation(allocation.status, 'payment_confirmed');
      allocation.paymentId = paymentId;
      allocation.heldAt = now;
      held.push(publicAllocation(allocation));
      this.queue(heldEvent(publicAllocation(allocation), allocation, now));
    }
    return held;
  }

  async applyRefund(environment: Environment, refund: RefundFact) {
    for (const allocation of this.allocations.values()) {
      if (allocation.environment !== environment || allocation.paymentId !== refund.paymentId || allocation.template) continue;
      const action = refundAction(allocation, refund.refunded);
      if (action.kind === 'cancel') {
        allocation.status = transitionAllocation(allocation.status, 'cancel');
        this.voidClawbacks(allocation.id);
      } else if (action.kind === 'clawback') {
        const exists = [...this.adjustments.values()].some((entry) => entry.sourceAllocationId === allocation.id
          && entry.sourceRefundId === refund.refundId);
        if (exists) continue;
        const adjustment: MemoryAdjustment = { id: newId('padj'), environment, projectId: allocation.projectId,
          merchantAccountId: allocation.merchantAccountId, payeeId: allocation.payeeId, amount: -action.amount, reason: 'clawback',
          sourceAllocationId: allocation.id, sourceRefundId: refund.refundId, payoutId: null, voidedAt: null,
          createdAt: this.clock().toISOString() };
        this.adjustments.set(adjustment.id, adjustment);
      }
    }
  }

  async setPayeeDestination(environment: Environment, projectId: string, payeeId: string, destination: PayoutDestination, now: Date) {
    const payee = this.payees.get(payeeId);
    if (!payee || payee.environment !== environment || payee.projectId !== projectId) return null;
    if (!sameDestination(payee.destination, destination)) {
      payee.destination = normalizeDestination(destination);
      payee.destinationHoldUntil = new Date(now.getTime() + DESTINATION_HOLD_MS).toISOString();
    }
    return publicPayee(payee);
  }

  async recordPayeeVerification(environment: Environment, projectId: string, payeeId: string, verification: PayeeVerification) {
    const payee = this.payees.get(payeeId);
    if (!payee || payee.environment !== environment || payee.projectId !== projectId) return null;
    payee.verification = verification;
    return publicPayee(payee);
  }

  async insertAllocations(context: PayoutContext, rows: NewAllocation[]) {
    return rows.map((row) => {
      const existing = [...this.allocations.values()].find((entry) => entry.environment === context.environment
        && entry.resourceType === row.resourceType && entry.resourceId === row.resourceId && entry.payeeId === row.payeeId
        && (entry.resourceType !== 'payment_link' || entry.template));
      if (existing && (row.resourceType !== 'payment_link' || row.template)) return publicAllocation(existing);
      const allocation: MemoryAllocation = {
        ...row, id: newId('pal'), environment: context.environment, organizationId: context.organizationId,
        projectId: context.projectId, consumerServiceId: context.consumerServiceId, payoutId: null,
        createdAt: row.createdAt ?? this.clock().toISOString(),
      };
      this.allocations.set(allocation.id, allocation);
      return publicAllocation(allocation);
    });
  }

  async getSettings(environment: Environment, projectId: string) {
    return this.policy(environment, projectId);
  }

  private policy(environment: Environment, projectId: string) {
    return this.settings.get(`${environment}:${projectId}`) ?? DEFAULT_PAYOUT_POLICY;
  }

  async poolSummaries(environment: Environment, merchantAccountId: string, payeeId?: string) {
    const byPayee = new Map<string, { released: number; settling: number }>();
    const now = this.clock();
    for (const allocation of this.allocations.values()) {
      if (allocation.environment !== environment || allocation.merchantAccountId !== merchantAccountId
        || allocation.status !== 'released' || (payeeId && allocation.payeeId !== payeeId)) continue;
      const totals = byPayee.get(allocation.payeeId) ?? { released: 0, settling: 0 };
      const days = this.policy(environment, allocation.projectId).settlementHoldDays;
      if (Date.parse(allocation.heldAt ?? allocation.createdAt) <= settlementCutoff(now, days).getTime()) totals.released += allocation.amount;
      else totals.settling += allocation.amount;
      byPayee.set(allocation.payeeId, totals);
    }
    const summaries = [];
    for (const [id, { released, settling }] of byPayee) {
      const payee = this.payees.get(id)!;
      if (payee.status !== 'active') continue;
      const adjustments = [...this.adjustments.values()]
        .filter((entry) => entry.payeeId === id && entry.merchantAccountId === merchantAccountId && entry.payoutId === null
          && entry.voidedAt === null)
        .reduce((sum, entry) => sum + entry.amount, 0);
      const scheduled = [...this.payouts.values()]
        .filter((payout) => payout.environment === environment && payout.merchantAccountId === merchantAccountId
          && payout.payeeId === id && payout.trigger === 'schedule' && payout.status !== 'failed')
        .map((payout) => payout.createdAt).sort().at(-1) ?? null;
      summaries.push({
        payeeId: id, projectId: payee.projectId, available: released + adjustments, settling, hasDestination: payee.destination !== null,
        destinationHoldUntil: payee.destinationHoldUntil, lastScheduledPayoutAt: scheduled,
        verified: payee.verification !== null,
      });
    }
    return summaries;
  }

  async cashedOutToday(environment: Environment, payeeId: string, now: Date) {
    const { start, end } = manilaDay(now);
    return [...this.payouts.values()]
      .filter((payout) => payout.environment === environment && payout.payeeId === payeeId && payout.trigger === 'cash_out'
        && payout.status !== 'failed' && Date.parse(payout.createdAt) >= start.getTime() && Date.parse(payout.createdAt) < end.getTime())
      .reduce((sum, payout) => sum + payout.gross, 0);
  }

  // No await between reading the pool and pooling it, so the in-memory version is atomic too.
  async createPayout(environment: Environment, input: CreatePayoutInput) {
    const payee = this.payees.get(input.payeeId);
    const clock = this.clock();
    if (!payee || payee.environment !== environment) return { skipped: 'payee_not_found' };
    const policy = this.policy(environment, payee.projectId);
    if (policy.requirePayeeVerification && !payee.verification) return { skipped: 'payee_unverified' };
    if (!payee.destination) return { skipped: 'no_destination' };
    if (payee.destinationHoldUntil && Date.parse(payee.destinationHoldUntil) > clock.getTime()) return { skipped: 'destination_hold' };
    let remainingDailyCap: number | undefined;
    if (input.dailyCap !== undefined) {
      const { start, end } = manilaDay(clock);
      const cashedOut = [...this.payouts.values()].filter((payout) => payout.environment === environment
        && payout.payeeId === input.payeeId && payout.trigger === 'cash_out' && payout.status !== 'failed'
        && Date.parse(payout.createdAt) >= start.getTime() && Date.parse(payout.createdAt) < end.getTime())
        .reduce((sum, payout) => sum + payout.gross, 0);
      remainingDailyCap = input.dailyCap - cashedOut;
      if (remainingDailyCap <= 0) return { skipped: 'daily_cap_reached' };
    }
    const released = [...this.allocations.values()].filter((entry) => entry.environment === environment
      && entry.payeeId === input.payeeId && entry.merchantAccountId === input.merchantAccountId && entry.status === 'released');
    const cutoff = settlementCutoff(clock, policy.settlementHoldDays).getTime();
    const allocations = released.filter((entry) => Date.parse(entry.heldAt ?? entry.createdAt) <= cutoff);
    const adjustments = [...this.adjustments.values()].filter((entry) => entry.environment === environment
      && entry.payeeId === input.payeeId && entry.merchantAccountId === input.merchantAccountId && entry.payoutId === null
      && entry.voidedAt === null);
    if (!allocations.length) return { skipped: released.length ? 'in_settlement' : 'nothing_released' };
    const composed = input.compose({
      allocations: allocations.map((entry) => ({ id: entry.id, amount: entry.amount, createdAt: entry.createdAt })),
      adjustments: adjustments.map((entry) => ({ id: entry.id, amount: entry.amount, createdAt: entry.createdAt })),
    }, { ...(remainingDailyCap === undefined ? {} : { remainingDailyCap }) });
    if ('skip' in composed) return { skipped: composed.skip };
    const now = this.clock().toISOString();
    const payout: MemoryPayout = {
      id: newId('po'), environment, organizationId: payee.organizationId, consumerServiceId: payee.consumerServiceId,
      projectId: payee.projectId, payeeId: payee.id, merchantAccountId: input.merchantAccountId, gross: composed.gross,
      fee: composed.fee, net: composed.net, trigger: input.trigger, status: 'draft', failureCode: null,
      destination: payee.destination, resolutionNote: null, resolvedBy: null, createdAt: now, updatedAt: now,
    };
    this.payouts.set(payout.id, payout);
    for (const id of composed.allocationIds) this.moveAllocation(id, 'pool', payout.id);
    for (const id of composed.adjustmentIds) this.adjustments.get(id)!.payoutId = payout.id;
    return publicPayout(payout);
  }

  async beginAttempt(environment: Environment, payoutId: string) {
    const payout = this.requirePayout(environment, payoutId);
    payout.status = transitionPayout(payout.status, 'submit');
    payout.updatedAt = this.clock().toISOString();
    const attempt: MemoryAttempt = {
      id: newId('pta'), environment, payoutId, referenceNumber: referenceNumberFor(payoutId),
      callbackToken: randomBytes(32).toString('base64url'), transferId: null, providerStatus: null, fee: null,
      failureCode: null, submittedAt: this.clock().toISOString(),
    };
    this.attempts.set(attempt.id, attempt);
    return { referenceNumber: attempt.referenceNumber, callbackToken: attempt.callbackToken };
  }

  async recordOutcome(environment: Environment, payoutId: string, event: PayoutEvent, detail: OutcomeDetail = {}) {
    const payout = this.requirePayout(environment, payoutId);
    const next = transitionPayout(payout.status, event);
    const attempt = [...this.attempts.values()].find((entry) => entry.payoutId === payoutId && entry.providerStatus !== 'failed');
    if (attempt) {
      if (detail.transferId) attempt.transferId = detail.transferId;
      if (detail.providerStatus) attempt.providerStatus = detail.providerStatus;
      if (detail.fee !== undefined) attempt.fee = detail.fee;
      if (detail.failureCode) attempt.failureCode = detail.failureCode;
      if (next === 'failed') attempt.providerStatus = 'failed';
    }
    payout.status = next;
    payout.updatedAt = this.clock().toISOString();
    if (detail.failureCode) payout.failureCode = detail.failureCode;
    if (detail.note) payout.resolutionNote = detail.note;
    if (detail.actor) payout.resolvedBy = detail.actor;
    if (next === 'paid' || next === 'failed') {
      for (const allocation of this.allocations.values()) {
        if (allocation.payoutId !== payoutId || allocation.status !== 'pooled') continue;
        this.moveAllocation(allocation.id, next === 'paid' ? 'payout_paid' : 'payout_failed', next === 'paid' ? payoutId : null);
      }
      if (next === 'failed') {
        for (const adjustment of this.adjustments.values()) if (adjustment.payoutId === payoutId) adjustment.payoutId = null;
      }
      const payee = this.payees.get(payout.payeeId)!;
      this.queue(payoutEvent(publicPayout(payout), payee, payout, next, payout.failureCode, payout.updatedAt));
    }
    return publicPayout(payout);
  }

  async openAttempts(environment: Environment, now: Date, payoutId?: string) {
    const open: OpenAttempt[] = [];
    for (const attempt of this.attempts.values()) {
      if (attempt.environment !== environment || attempt.providerStatus === 'failed') continue;
      if (payoutId !== undefined && attempt.payoutId !== payoutId) continue;
      const payout = this.payouts.get(attempt.payoutId)!;
      const stale = payout.status === 'submitting' && now.getTime() - Date.parse(attempt.submittedAt) >= SUBMITTING_GRACE_MS;
      if (payout.status !== 'pending' && payout.status !== 'unknown' && !stale) continue;
      open.push({ payoutId: payout.id, merchantAccountId: payout.merchantAccountId, referenceNumber: attempt.referenceNumber,
        transferId: attempt.transferId, status: payout.status as OpenAttempt['status'], submittedAt: attempt.submittedAt });
    }
    return open;
  }

  async payoutDestination(environment: Environment, payoutId: string) {
    return this.requirePayout(environment, payoutId).destination;
  }

  async staleDrafts(environment: Environment, before: Date) {
    return [...this.payouts.values()].filter((payout) => payout.environment === environment && payout.status === 'draft'
      && Date.parse(payout.createdAt) < before.getTime()).map((payout) => payout.id);
  }

  async attemptByCallbackToken(token: string) {
    const attempt = [...this.attempts.values()].find((entry) => entry.callbackToken === token);
    return attempt ? { environment: attempt.environment, payoutId: attempt.payoutId } : null;
  }

  async listPayees(environment: Environment, projectId: string, query: PageQuery) {
    return pageOf([...this.payees.values()].filter((payee) => payee.environment === environment && payee.projectId === projectId)
      .map(publicPayee), query);
  }

  async changeAllocation(environment: Environment, projectId: string, allocationId: string, event: 'release' | 'cancel') {
    const allocation = this.allocations.get(allocationId);
    if (!allocation || allocation.environment !== environment || allocation.projectId !== projectId || allocation.template) {
      throw new PayMongoError('Allocation not found', 404, 'ALLOCATION_NOT_FOUND');
    }
    try {
      const moved = this.moveAllocation(allocationId, event);
      if (event === 'cancel') this.voidClawbacks(allocationId);
      return moved;
    } catch (error) {
      return invalidAllocationState(error);
    }
  }

  /** A cancelled share was never paid, so refund clawbacks taken from it no longer apply. */
  private voidClawbacks(allocationId: string): void {
    for (const adjustment of this.adjustments.values()) {
      if (adjustment.sourceAllocationId === allocationId && adjustment.payoutId === null && adjustment.voidedAt === null) {
        adjustment.voidedAt = this.clock().toISOString();
      }
    }
  }

  async earnings(environment: Environment, payeeId: string, now: Date) {
    const allocations = [...this.allocations.values()].filter((entry) => entry.environment === environment
      && entry.payeeId === payeeId && !entry.template);
    const sum = (status: AllocationStatus) => allocations.filter((entry) => entry.status === status)
      .reduce((total, entry) => total + entry.amount, 0);
    const adjustments = [...this.adjustments.values()]
      .filter((entry) => entry.payeeId === payeeId && entry.payoutId === null && entry.voidedAt === null)
      .reduce((total, entry) => total + entry.amount, 0);
    const payouts = [...this.payouts.values()].filter((payout) => payout.environment === environment && payout.payeeId === payeeId);
    const weekStart = manilaWeekStart(now).getTime();
    const projectId = this.payees.get(payeeId)?.projectId ?? '';
    const cutoff = settlementCutoff(now, this.policy(environment, projectId).settlementHoldDays).getTime();
    const settling = allocations.filter((entry) => entry.status === 'released' && Date.parse(entry.heldAt ?? entry.createdAt) > cutoff)
      .reduce((total, entry) => total + entry.amount, 0);
    return {
      awaitingPayment: sum('awaiting_payment'),
      held: sum('held'),
      settling,
      available: sum('released') - settling + adjustments,
      inFlight: payouts.filter((payout) => IN_FLIGHT.includes(payout.status)).reduce((total, payout) => total + payout.net, 0),
      paidThisWeek: payouts.filter((payout) => payout.status === 'paid' && Date.parse(payout.createdAt) >= weekStart)
        .reduce((total, payout) => total + payout.net, 0),
    };
  }

  async listPayouts(environment: Environment, projectId: string, query: PageQuery & { payeeId?: string; status?: PayoutStatus }) {
    return pageOf([...this.payouts.values()].filter((payout) => payout.environment === environment && payout.projectId === projectId
      && (!query.payeeId || payout.payeeId === query.payeeId) && (!query.status || payout.status === query.status))
      .map(publicPayout), query);
  }

  async getPayout(environment: Environment, projectId: string, payoutId: string) {
    const payout = this.payouts.get(payoutId);
    return payout && payout.environment === environment && payout.projectId === projectId ? publicPayout(payout) : null;
  }

  async saveSettings(environment: Environment, projectId: string, policy: PayoutPolicy) {
    this.settings.set(`${environment}:${projectId}`, policy);
    return policy;
  }

  async payoutCounts(environment: Environment, projectId: string) {
    const counts = emptyCounts();
    for (const payout of this.payouts.values()) {
      if (payout.environment === environment && payout.projectId === projectId) counts[payout.status] += 1;
    }
    return counts;
  }

  /** Changes one allocation's status through the ledger's transition table. */
  moveAllocation(id: string, event: AllocationEvent, payoutId?: string | null): AllocationRecord {
    const allocation = this.allocations.get(id);
    if (!allocation) throw new PayMongoError('Allocation not found', 404, 'ALLOCATION_NOT_FOUND');
    allocation.status = transitionAllocation(allocation.status, event);
    if (payoutId !== undefined) allocation.payoutId = payoutId;
    return publicAllocation(allocation);
  }

  private requirePayout(environment: Environment, payoutId: string): MemoryPayout {
    const payout = this.payouts.get(payoutId);
    if (!payout || payout.environment !== environment) throw new PayMongoError('Payout not found', 404, 'PAYOUT_NOT_FOUND');
    return payout;
  }
}


function publicPayee(payee: MemoryPayee): Payee {
  return { id: payee.id, projectId: payee.projectId, externalRef: payee.externalRef, legalName: payee.legalName, status: payee.status,
    destination: payee.destination, destinationHoldUntil: payee.destinationHoldUntil,
    verification: payee.verification, createdAt: payee.createdAt };
}

function publicAllocation(allocation: MemoryAllocation): AllocationRecord {
  const { environment: _environment, organizationId: _organizationId, consumerServiceId: _consumerServiceId, heldAt: _heldAt, ...rest } = allocation;
  return { ...rest };
}

function publicPayout(payout: PayoutRecord): PayoutRecord {
  return { id: payout.id, payeeId: payout.payeeId, projectId: payout.projectId, merchantAccountId: payout.merchantAccountId,
    gross: payout.gross, fee: payout.fee, net: payout.net, trigger: payout.trigger, status: payout.status,
    failureCode: payout.failureCode, createdAt: payout.createdAt, updatedAt: payout.updatedAt };
}
