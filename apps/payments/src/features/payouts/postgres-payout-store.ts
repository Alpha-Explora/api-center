import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { funded } from '../../shared/project-finance';
import { PayMongoError } from '../../shared/payment-errors';
import type { PayoutDestination } from './money-mover';
import type { PayeeVerification } from './payee-verification';
import {
  transitionAllocation,
  transitionPayout,
  type AllocationStatus,
  type PayoutEvent,
  type PayoutStatus,
  type PoolEntry,
} from './payout-ledger';
import { DEFAULT_PAYOUT_POLICY, manilaDay, manilaWeekStart, settlementCutoff, type PayoutPolicy } from './payout-policy';
import {
  DESTINATION_HOLD_MS,
  IN_FLIGHT,
  SUBMITTING_GRACE_MS,
  decodeCursor,
  emptyCounts,
  heldEvent,
  invalidAllocationState,
  newId,
  normalizeDestination,
  pageLimit,
  paged,
  payoutEvent,
  referenceNumberFor,
  refundAction,
  sameDestination,
  type AllocationRecord,
  type CreatePayoutInput,
  type Environment,
  type NewAllocation,
  type OutcomeDetail,
  type PageQuery,
  type Payee,
  type PayoutContext,
  type PayoutRecord,
  type PayoutStore,
  type PayoutStoreEvent,
  type RefundFact,
} from './payout-store-model';
import type { Unchecked } from '../../shared/unchecked';

const PAYOUT_COLUMNS = `id, payee_id, project_id, merchant_account_id, gross, fee, net, trigger, status, failure_code, created_at, updated_at`;
const PAYEE_COLUMNS = `id, project_id, external_ref, legal_name, status, destination,
  CASE WHEN environment='test' AND EXISTS (SELECT FROM shared_payment.project_payout_settings cfg
    WHERE cfg.environment='test' AND cfg.project_id=payees.project_id AND cfg.skip_test_hold)
    THEN NULL ELSE destination_hold_until END AS destination_hold_until, created_at,
  verified_by, verified_at, verification_method, verification_reference`;
const ALLOCATION_COLUMNS = `id, payee_id, project_id, merchant_account_id, resource_type, resource_id, reference_id, template,
  payment_id, amount, gross_amount, status, payout_id, created_at`;

export class PostgresPayoutStore implements PayoutStore {
  constructor(readonly pool: Pool, private readonly clock: () => Date = () => new Date()) {}

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async upsertPayee(context: PayoutContext, input: { externalRef: string; legalName: string }) {
    const inserted = await this.pool.query(
      `INSERT INTO shared_payment.payees (id, environment, organization_id, project_id, consumer_service_id, external_ref, legal_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (environment, project_id, external_ref) DO NOTHING
       RETURNING ${PAYEE_COLUMNS}`,
      [newId('pye'), context.environment, context.organizationId, context.projectId, context.consumerServiceId,
        input.externalRef, input.legalName],
    );
    if (inserted.rows[0]) return { payee: payeeRow(inserted.rows[0]), created: true };
    const existing = await this.pool.query(
      `SELECT ${PAYEE_COLUMNS} FROM shared_payment.payees WHERE environment = $1 AND project_id = $2 AND external_ref = $3`,
      [context.environment, context.projectId, input.externalRef],
    );
    return { payee: payeeRow(existing.rows[0]), created: false };
  }

  async getPayee(environment: Environment, projectId: string, payeeId: string, organizationId?: string) {
    const result = await this.pool.query(
      `SELECT ${PAYEE_COLUMNS} FROM shared_payment.payees WHERE environment = $1 AND project_id = $2 AND id = $3
        AND ($4::text IS NULL OR organization_id = $4)`,
      [environment, projectId, payeeId, organizationId ?? null],
    );
    return result.rows[0] ? payeeRow(result.rows[0]) : null;
  }

  async findPayees(environment: Environment, projectId: string, payeeIds: string[]) {
    if (!payeeIds.length) return [];
    const result = await this.pool.query(
      `SELECT ${PAYEE_COLUMNS} FROM shared_payment.payees WHERE environment = $1 AND project_id = $2 AND id = ANY($3::text[])
        AND NOT EXISTS(SELECT FROM shared_payment.project_beneficiaries b WHERE b.environment=$1 AND b.project_id=$2
          AND b.payee_id=payees.id AND b.approved AND b.retired_at IS NULL)`,
      [environment, projectId, payeeIds]);
    return result.rows.map(payeeRow);
  }

  async holdForPayment(environment: Environment, resource: { type: AllocationRecord['resourceType']; id: string }, paymentId: string,
    client?: PoolClient) {
    const work = async (target: PoolClient) => {
      const now = this.clock().toISOString();
      let result;
      if (resource.type === 'payment_link') {
        const templates = await target.query(
          `SELECT id FROM shared_payment.payout_allocations
            WHERE environment = $1 AND resource_type = 'payment_link' AND resource_id = $2 AND template ORDER BY id`,
          [environment, resource.id]);
        const ids = templates.rows.map(() => newId('pal'));
        result = await target.query(
          `INSERT INTO shared_payment.payout_allocations (id, environment, organization_id, project_id, consumer_service_id,
             merchant_account_id, payee_id, resource_type, resource_id, reference_id, template, payment_id, amount, gross_amount, status, held_at, revenue_price)
           SELECT pick.new_id, t.environment, t.organization_id, t.project_id, t.consumer_service_id, t.merchant_account_id,
                  t.payee_id, t.resource_type, t.resource_id, t.reference_id, false, $1, t.amount, t.gross_amount, 'held', $4, t.revenue_price
             FROM unnest($2::text[], $3::text[]) AS pick(template_id, new_id)
             JOIN shared_payment.payout_allocations t ON t.id = pick.template_id
           ON CONFLICT DO NOTHING
           RETURNING ${ALLOCATION_COLUMNS}, organization_id, consumer_service_id`,
          [paymentId, templates.rows.map((row) => row.id), ids, now]);
      } else result = await target.query(
          `UPDATE shared_payment.payout_allocations SET status = 'held', payment_id = $3, held_at = $5, updated_at = now()
            WHERE environment = $1 AND resource_type = $4 AND resource_id = $2 AND status = 'awaiting_payment'
              AND payment_id IS NULL AND NOT template
           RETURNING ${ALLOCATION_COLUMNS}, organization_id, consumer_service_id`,
          [environment, resource.id, paymentId, resource.type, now]);
      const held = result.rows.map(allocationRow);
      for (const [index, allocation] of held.entries()) {
        await insertOutbox(target, environment, heldEvent(allocation, {
          organizationId: result.rows[index].organization_id, consumerServiceId: result.rows[index].consumer_service_id }, now));
      }
      return held;
    };
    return client ? work(client) : this.transaction(work);
  }

  async applyRefund(environment: Environment, refund: RefundFact, client?: PoolClient) {
    const work = async (target: PoolClient) => {
      await target.query(
        `SELECT id FROM shared_payment.payees WHERE id IN (
           SELECT payee_id FROM shared_payment.payout_allocations WHERE environment = $1 AND payment_id = $2 AND NOT template)
         ORDER BY id FOR UPDATE`, [environment, refund.paymentId]);
      const allocations = await target.query(
        `SELECT ${ALLOCATION_COLUMNS} FROM shared_payment.payout_allocations
          WHERE environment = $1 AND payment_id = $2 AND NOT template ORDER BY id FOR UPDATE`, [environment, refund.paymentId]);
      for (const allocation of allocations.rows.map(allocationRow)) {
        const action = refundAction(allocation, refund.refunded);
        if (action.kind === 'cancel') {
          await target.query(`UPDATE shared_payment.payout_allocations SET status = $2, updated_at = now() WHERE id = $1`,
            [allocation.id, transitionAllocation(allocation.status, 'cancel')]);
          await voidClawbacks(target, allocation.id);
        } else if (action.kind === 'clawback') {
          await target.query(
            `INSERT INTO shared_payment.payee_adjustments (id, environment, project_id, merchant_account_id, payee_id, amount, reason,
               source_allocation_id, source_refund_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'clawback', $7, $8)
             ON CONFLICT DO NOTHING`,
            [newId('padj'), environment, allocation.projectId, allocation.merchantAccountId, allocation.payeeId, -action.amount,
              allocation.id, refund.refundId]);
        }
      }
    };
    return client ? work(client) : this.transaction(work);
  }

  async setPayeeDestination(environment: Environment, projectId: string, payeeId: string, destination: PayoutDestination, now: Date) {
    return this.transaction(async (client) => {
      const current = await client.query(
        `SELECT ${PAYEE_COLUMNS} FROM shared_payment.payees WHERE environment = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [environment, projectId, payeeId],
      );
      if (!current.rows[0]) return null;
      if (sameDestination(current.rows[0].destination, destination)) return payeeRow(current.rows[0]);
      const updated = await client.query(
        `UPDATE shared_payment.payees SET destination = $2::jsonb, destination_hold_until = $3,
          linked_wallet_onboarding_id = NULL, updated_at = now()
         WHERE id = $1 RETURNING ${PAYEE_COLUMNS}`,
        [payeeId, JSON.stringify(normalizeDestination(destination)), new Date(now.getTime() + DESTINATION_HOLD_MS)],
      );
      return payeeRow(updated.rows[0]);
    });
  }

  async recordPayeeVerification(environment: Environment, projectId: string, payeeId: string, verification: PayeeVerification) {
    const result = await this.pool.query(
      `UPDATE shared_payment.payees SET verified_by = $4, verified_at = $5, verification_method = $6,
        verification_reference = $7, updated_at = CASE WHEN
          ROW(verified_by, verified_at, verification_method, verification_reference)
            IS DISTINCT FROM ROW($4::text, $5::timestamptz, $6::text, $7::text) THEN now() ELSE updated_at END
        WHERE environment = $1 AND project_id = $2 AND id = $3 RETURNING ${PAYEE_COLUMNS}`,
      [environment, projectId, payeeId, verification.verifiedBy, verification.verifiedAt, verification.method, verification.reference],
    );
    return result.rows[0] ? payeeRow(result.rows[0]) : null;
  }

  async insertAllocations(context: PayoutContext, rows: NewAllocation[], client?: PoolClient): Promise<AllocationRecord[]> {
    if (!client) return this.transaction((target) => this.insertAllocations(context, rows, target));
    const target = client;
    const created: AllocationRecord[] = [];
    for (const row of rows) {
      const result = await target.query(
        `INSERT INTO shared_payment.payout_allocations (id, environment, organization_id, project_id, consumer_service_id,
           merchant_account_id, payee_id, resource_type, resource_id, reference_id, template, payment_id, amount, gross_amount,
           status, created_at, revenue_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, COALESCE($16::timestamptz, now()),$17)
         ON CONFLICT DO NOTHING
         RETURNING ${ALLOCATION_COLUMNS}`,
        [newId('pal'), context.environment, context.organizationId, context.projectId, context.consumerServiceId,
          row.merchantAccountId, row.payeeId, row.resourceType, row.resourceId, row.referenceId, row.template, row.paymentId,
          row.amount, row.grossAmount, row.status, row.createdAt ?? null,row.price??null],
      );
      if (result.rows[0]) {
        created.push(allocationRow(result.rows[0]));
        continue;
      }
      const existing = await target.query(
        `SELECT ${ALLOCATION_COLUMNS} FROM shared_payment.payout_allocations
          WHERE environment = $1 AND resource_type = $2 AND resource_id = $3 AND payee_id = $4
            AND (resource_type <> 'payment_link' OR template)`,
        [context.environment, row.resourceType, row.resourceId, row.payeeId]);
      if (existing.rows[0]) created.push(allocationRow(existing.rows[0]));
    }
    return created;
  }

  async getSettings(environment: Environment, projectId: string) {
    const result = await this.pool.query(
      `SELECT * FROM shared_payment.project_payout_settings WHERE environment = $1 AND project_id = $2`, [environment, projectId]);
    const row = result.rows[0];
    if (!row) return environment === 'live'
      ? { ...DEFAULT_PAYOUT_POLICY, minimumPayout: 10_000, onDemand: null, requirePayeeVerification: true }
      : DEFAULT_PAYOUT_POLICY;
    return {
      schedule: row.schedule_weekday === null ? null : { weekday: row.schedule_weekday, hour: row.schedule_hour },
      immediate: row.immediate,
      thresholdCentavos: row.threshold_centavos === null ? null : Number(row.threshold_centavos),
      onDemand: row.on_demand_minimum === null ? null
        : { minimum: Number(row.on_demand_minimum), dailyCap: Number(row.on_demand_daily_cap) },
      feeBearer: { scheduled: row.scheduled_fee_bearer, cashOut: row.cash_out_fee_bearer },
      minimumPayout: Number(row.minimum_payout),
      transferFee: Number(row.transfer_fee),
      skipTestHold: row.skip_test_hold,
      testingMax: row.testing_max,
      testingUntil: row.testing_until?.toISOString() ?? null,
      settlementHoldDays: row.settlement_hold_days,
      requirePayeeVerification: row.require_payee_verification,
    } satisfies PayoutPolicy;
  }

  async poolSummaries(environment: Environment, merchantAccountId: string, payeeId?: string) {
    const result = await this.pool.query(
      `SELECT p.id AS payee_id, p.project_id, p.destination IS NOT NULL AS has_destination, p.destination_hold_until,
              p.verified_at IS NOT NULL AS verified,
              released.total - released.settling + COALESCE(adjusted.total, 0) AS available,
              released.settling, scheduled.last_at
         FROM (SELECT a.payee_id, sum(a.amount) AS total, COALESCE(sum(a.amount) FILTER (
                 WHERE NOT shared_payment.share_settled(a.environment,a.project_id,a.payment_id)
                   OR COALESCE(a.held_at, a.created_at) > $4::timestamptz - COALESCE(s.settlement_hold_days, $5) * interval '24 hours'
               ), 0) AS settling
                 FROM shared_payment.payout_allocations a
                 LEFT JOIN shared_payment.project_payout_settings s ON s.environment = a.environment AND s.project_id = a.project_id
                WHERE a.environment = $1 AND a.merchant_account_id = $2 AND a.status = 'released'
                  AND ($3::text IS NULL OR a.payee_id = $3) GROUP BY a.payee_id) released
         JOIN shared_payment.payees p ON p.id = released.payee_id AND p.status = 'active'
         LEFT JOIN (SELECT payee_id, sum(amount) AS total FROM shared_payment.payee_adjustments
                     WHERE environment = $1 AND merchant_account_id = $2 AND payout_id IS NULL AND voided_at IS NULL
                     GROUP BY payee_id) adjusted
           ON adjusted.payee_id = p.id
         LEFT JOIN (SELECT payee_id, max(created_at) AS last_at FROM shared_payment.payouts
                     WHERE environment = $1 AND merchant_account_id = $2 AND trigger = 'schedule'
                       AND status <> 'failed' GROUP BY payee_id) scheduled
           ON scheduled.payee_id = p.id`,
      [environment, merchantAccountId, payeeId ?? null, this.clock(), DEFAULT_PAYOUT_POLICY.settlementHoldDays],
    );
    return result.rows.map((row) => ({
      payeeId: row.payee_id,
      projectId: row.project_id,
      available: Number(row.available),
      settling: Number(row.settling),
      hasDestination: row.has_destination,
      verified: row.verified,
      destinationHoldUntil: row.destination_hold_until ? new Date(row.destination_hold_until).toISOString() : null,
      lastScheduledPayoutAt: row.last_at ? new Date(row.last_at).toISOString() : null,
    }));
  }

  async cashedOutToday(environment: Environment, payeeId: string, now: Date) {
    const { start, end } = manilaDay(now);
    const result = await this.pool.query(
      `SELECT COALESCE(sum(gross), 0) AS total FROM shared_payment.payouts
        WHERE environment = $1 AND payee_id = $2 AND trigger = 'cash_out' AND status <> 'failed'
          AND created_at >= $3 AND created_at < $4`,
      [environment, payeeId, start, end],
    );
    return Number(result.rows[0].total);
  }

  async createPayout(environment: Environment, input: CreatePayoutInput) {
    return this.transaction(async (client) => {
      const payee = await client.query(
        `SELECT p.id, p.organization_id, p.project_id, p.consumer_service_id, p.destination, p.destination_hold_until, p.verified_at,
          s.skip_test_hold, s.settlement_hold_days, s.require_payee_verification FROM shared_payment.payees p
          LEFT JOIN shared_payment.project_payout_settings s ON s.environment = p.environment AND s.project_id = p.project_id
          WHERE p.environment = $1 AND p.id = $2 AND p.status = 'active' FOR UPDATE OF p`, [environment, input.payeeId]);
      if (!payee.rows[0]) return { skipped: 'payee_not_found' };
      if ((environment === 'live' || payee.rows[0].require_payee_verification) && !payee.rows[0].verified_at) return { skipped: 'payee_unverified' };
      if (!payee.rows[0].destination) return { skipped: 'no_destination' };
      const clock = this.clock();
      const held = payee.rows[0].destination_hold_until && new Date(payee.rows[0].destination_hold_until).getTime() > clock.getTime();
      if (held && !(environment === 'test' && payee.rows[0].skip_test_hold) && !(environment === 'live' && input.pilotId)) {
        return { skipped: 'destination_hold' };
      }
      let remainingDailyCap: number | undefined;
      if (input.dailyCap !== undefined) {
        const { start, end } = manilaDay(clock);
        const cashedOut = await client.query(
          `SELECT COALESCE(sum(gross), 0) AS total FROM shared_payment.payouts
            WHERE environment = $1 AND payee_id = $2 AND trigger = 'cash_out' AND status <> 'failed' AND created_at >= $3 AND created_at < $4`,
          [environment, input.payeeId, start, end]);
        remainingDailyCap = input.dailyCap - Number(cashedOut.rows[0].total);
        if (remainingDailyCap <= 0) return { skipped: 'daily_cap_reached' };
      }
      const allocations = await client.query(
        `SELECT id, amount, created_at, COALESCE(held_at, created_at) AS confirmed_at FROM shared_payment.payout_allocations
          WHERE environment = $1 AND payee_id = $2 AND merchant_account_id = $3 AND status = 'released'
            AND shared_payment.share_settled(environment,project_id,payment_id) FOR UPDATE`,
        [environment, input.payeeId, input.merchantAccountId]);
      if (!allocations.rows.length) return { skipped: 'nothing_released' };
      const cutoff = settlementCutoff(clock, payee.rows[0].settlement_hold_days ?? DEFAULT_PAYOUT_POLICY.settlementHoldDays).getTime();
      const settled = allocations.rows.filter((row) => new Date(row.confirmed_at).getTime() <= cutoff);
      if (!settled.length) return { skipped: 'in_settlement' };
      const adjustments = await client.query(
        `SELECT id, amount, created_at FROM shared_payment.payee_adjustments
          WHERE environment = $1 AND payee_id = $2 AND merchant_account_id = $3 AND payout_id IS NULL AND voided_at IS NULL FOR UPDATE`,
        [environment, input.payeeId, input.merchantAccountId]);
      const sponsored = environment === 'live' && input.pilotId && !!(await client.query(
        `SELECT 1 FROM shared_payment.payee_cashout_requests WHERE project_id=$1 AND payee_id=$2 AND approval_id=$3
          AND weekly_period IS NOT NULL AND rejected_by IS NULL AND payout_id IS NULL AND expires_at>now() FOR UPDATE`,
        [payee.rows[0].project_id,input.payeeId,input.pilotId])).rowCount;
      const composed = input.compose({ allocations: settled.map(entryRow), adjustments: adjustments.rows.map(entryRow) },
        { sponsored:!!sponsored, ...(remainingDailyCap === undefined ? {} : { remainingDailyCap }) });
      if ('skip' in composed) return { skipped: composed.skip };
      const owner = payee.rows[0];
      if (environment === 'live' && !await funded(client, owner.project_id, input.merchantAccountId, composed.net + composed.fee, input.walletBudget ?? 0, sponsored ? composed.fee : 0)) {
        return { skipped: 'project_funding_unavailable' };
      }
      if (environment === 'live') {
        const approved = await client.query(`SELECT a.testing_window FROM shared_payment.payout_pilots a JOIN shared_payment.payees p
          ON p.id=a.payee_id AND p.environment='live' AND p.project_id=a.project_id
          WHERE a.request_id=$1 AND a.payee_id=$2 AND a.project_id=$3 AND a.gross=$4 AND a.payout_id IS NULL
          AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp() AND shared_payment.pilot_fingerprint(p)=a.fingerprint`,
          [input.pilotId,input.payeeId,owner.project_id,composed.gross]);
        if (held && !approved.rows[0]?.testing_window) return { skipped: 'destination_hold' };
        if (!approved.rowCount || composed.adjustmentIds.length>0 || input.trigger!=='cash_out' || input.merchantAccountId!=='parent') {
          return { skipped: 'pilot_approval_mismatch' };
        }
      }
      const created = await client.query(
        `INSERT INTO shared_payment.payouts (id, environment, organization_id, project_id, consumer_service_id, merchant_account_id,
           payee_id, gross, fee, net, trigger, status, destination, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', $12::jsonb, $13, $13) RETURNING ${PAYOUT_COLUMNS}`,
        [newId('po'), environment, owner.organization_id, owner.project_id, owner.consumer_service_id, input.merchantAccountId,
          input.payeeId, composed.gross, composed.fee, composed.net, input.trigger, JSON.stringify(owner.destination), clock]);
      const payout = payoutRow(created.rows[0]);
      await client.query(
        `UPDATE shared_payment.payout_allocations SET status = 'pooled', payout_id = $2, updated_at = now()
          WHERE id = ANY($1::text[]) AND status = 'released'`, [composed.allocationIds, payout.id]);
      if (composed.adjustmentIds.length) {
        await client.query(`UPDATE shared_payment.payee_adjustments SET payout_id = $2, updated_at = now() WHERE id = ANY($1::text[])`,
          [composed.adjustmentIds, payout.id]);
      }
      return payout;
    });
  }

  async beginAttempt(environment: Environment, payoutId: string) {
    return this.transaction(async (client) => {
      const payout = await this.lockPayout(client, environment, payoutId);
      const next = transitionPayout(payout.status, 'submit');
      await client.query(`UPDATE shared_payment.payouts SET status = $2, updated_at = now() WHERE id = $1`, [payoutId, next]);
      const attempt = { referenceNumber: referenceNumberFor(payoutId), callbackToken: randomBytes(32).toString('base64url') };
      await client.query(
        `INSERT INTO shared_payment.payout_transfer_attempts (id, environment, payout_id, reference_number, callback_token, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newId('pta'), environment, payoutId, attempt.referenceNumber, attempt.callbackToken, this.clock()]);
      return attempt;
    });
  }

  async recordOutcome(environment: Environment, payoutId: string, event: PayoutEvent, detail: OutcomeDetail = {}) {
    return this.transaction(async (client) => {
      const current = await this.lockPayout(client, environment, payoutId);
      const next = transitionPayout(current.status, event);
      await client.query(
        `UPDATE shared_payment.payout_transfer_attempts
            SET provider_transfer_id = COALESCE($2, provider_transfer_id),
                provider_status = CASE WHEN $6 THEN 'failed' ELSE COALESCE($3, provider_status) END,
                fee = COALESCE($4, fee), failure_code = COALESCE($5, failure_code), last_checked_at = now(), updated_at = now()
          WHERE payout_id = $1 AND provider_status IS DISTINCT FROM 'failed'`,
        [payoutId, detail.transferId ?? null, detail.providerStatus ?? null, detail.fee ?? null, detail.failureCode ?? null, next === 'failed']);
      const updated = await client.query(
        `UPDATE shared_payment.payouts SET status = $2, failure_code = COALESCE($3, failure_code),
                resolution_note = COALESCE($4, resolution_note), resolved_by = COALESCE($5, resolved_by), updated_at = now()
          WHERE id = $1 RETURNING ${PAYOUT_COLUMNS}, organization_id, consumer_service_id`,
        [payoutId, next, detail.failureCode ?? null, detail.note ?? null, detail.actor ?? null]);
      const payout = payoutRow(updated.rows[0]);
      if (next === 'paid' || next === 'failed') {
        const target = transitionAllocation('pooled', next === 'paid' ? 'payout_paid' : 'payout_failed');
        const finished = await client.query(
          `UPDATE shared_payment.payout_allocations SET status = $2, payout_id = CASE WHEN $2 = 'released' THEN NULL ELSE payout_id END,
                  updated_at = now()
            WHERE payout_id = $1 AND status = 'pooled' RETURNING resource_type,reference_id`, [payoutId, target]);
        if (next === 'failed') {
          await client.query(`UPDATE shared_payment.payee_adjustments SET payout_id = NULL, updated_at = now() WHERE payout_id = $1`, [payoutId]);
        }
        const payee = await client.query(`SELECT external_ref FROM shared_payment.payees WHERE id = $1`, [payout.payeeId]);
        await insertOutbox(client, environment, payoutEvent(payout, { externalRef: payee.rows[0].external_ref },
          { organizationId: updated.rows[0].organization_id, consumerServiceId: updated.rows[0].consumer_service_id },
          next, payout.failureCode, this.clock().toISOString(),
          finished.rows.find(row=>row.resource_type==='earnings')?.reference_id));
      }
      return payout;
    });
  }

  async openAttempts(environment: Environment, now: Date, payoutId?: string) {
    const result = await this.pool.query(
      `SELECT p.id, p.merchant_account_id, p.status, a.reference_number, a.provider_transfer_id, a.submitted_at
         FROM shared_payment.payouts p
         JOIN shared_payment.payout_transfer_attempts a ON a.payout_id = p.id AND a.provider_status IS DISTINCT FROM 'failed'
        WHERE p.environment = $1
          AND ($3::text IS NULL OR p.id = $3)
          AND (p.status IN ('pending', 'unknown') OR (p.status = 'submitting' AND a.submitted_at <= $2))
        ORDER BY a.submitted_at`,
      [environment, new Date(now.getTime() - SUBMITTING_GRACE_MS), payoutId ?? null]);
    return result.rows.map((row) => ({
      payoutId: row.id, merchantAccountId: row.merchant_account_id, referenceNumber: row.reference_number,
      transferId: row.provider_transfer_id, status: row.status, submittedAt: new Date(row.submitted_at).toISOString(),
    }));
  }

  async payoutDestination(environment: Environment, payoutId: string) {
    const result = await this.pool.query(`SELECT destination FROM shared_payment.payouts WHERE environment = $1 AND id = $2`,
      [environment, payoutId]);
    if (!result.rows[0]) throw new PayMongoError('Payout not found', 404, 'PAYOUT_NOT_FOUND');
    return result.rows[0].destination as PayoutDestination;
  }

  async staleDrafts(environment: Environment, before: Date) {
    const result = await this.pool.query(
      `SELECT id FROM shared_payment.payouts WHERE environment = $1 AND status = 'draft' AND created_at < $2 ORDER BY created_at`,
      [environment, before]);
    return result.rows.map((row) => row.id as string);
  }

  async attemptByCallbackToken(token: string) {
    const result = await this.pool.query(
      `SELECT environment, payout_id FROM shared_payment.payout_transfer_attempts WHERE callback_token = $1`, [token]);
    return result.rows[0] ? { environment: result.rows[0].environment, payoutId: result.rows[0].payout_id } : null;
  }

  async listPayees(environment: Environment, projectId: string, query: PageQuery) {
    const after = decodeCursor(query.cursor);
    const limit = pageLimit(query.limit);
    const result = await this.pool.query(
      `SELECT ${PAYEE_COLUMNS} FROM shared_payment.payees
        WHERE environment = $1 AND project_id = $2 AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::text))
        ORDER BY created_at DESC, id DESC LIMIT $5`,
      [environment, projectId, after?.createdAt ?? null, after?.id ?? null, limit + 1]);
    return paged(result.rows.map(payeeRow), limit);
  }

  async changeAllocation(environment: Environment, projectId: string, allocationId: string, event: 'release' | 'cancel') {
    return this.transaction(async (client) => {
      const current = await client.query(
        `SELECT status FROM shared_payment.payout_allocations
          WHERE environment = $1 AND project_id = $2 AND id = $3 AND NOT template FOR UPDATE`, [environment, projectId, allocationId]);
      if (!current.rows[0]) throw new PayMongoError('Allocation not found', 404, 'ALLOCATION_NOT_FOUND');
      let next: AllocationStatus;
      try {
        next = transitionAllocation(current.rows[0].status, event);
      } catch (error) {
        return invalidAllocationState(error);
      }
      const updated = await client.query(
        `UPDATE shared_payment.payout_allocations SET status = $2, updated_at = now() WHERE id = $1 RETURNING ${ALLOCATION_COLUMNS}`,
        [allocationId, next]);
      if (event === 'cancel') await voidClawbacks(client, allocationId);
      return allocationRow(updated.rows[0]);
    });
  }

  async earnings(environment: Environment, payeeId: string, now: Date) {
    const result = await this.pool.query(
      `WITH allocations AS (
         SELECT a.amount, a.status, NOT shared_payment.share_settled(a.environment,a.project_id,a.payment_id)
           OR COALESCE(a.held_at, a.created_at) >
           $5::timestamptz - COALESCE(s.settlement_hold_days, $6) * interval '24 hours' AS inside_hold
         FROM shared_payment.payout_allocations a LEFT JOIN shared_payment.project_payout_settings s
           ON s.environment = a.environment AND s.project_id = a.project_id
         WHERE a.environment = $1 AND a.payee_id = $2 AND NOT a.template
       )
       SELECT
         COALESCE(sum(amount) FILTER (WHERE status = 'awaiting_payment'), 0) AS awaiting,
         COALESCE(sum(amount) FILTER (WHERE status = 'held'), 0) AS held,
         COALESCE(sum(amount) FILTER (WHERE status = 'released' AND inside_hold), 0) AS settling,
         COALESCE(sum(amount) FILTER (WHERE status = 'released' AND NOT inside_hold), 0)
           + (SELECT COALESCE(sum(amount), 0) FROM shared_payment.payee_adjustments
               WHERE environment = $1 AND payee_id = $2 AND payout_id IS NULL AND voided_at IS NULL) AS available,
         (SELECT COALESCE(sum(net), 0) FROM shared_payment.payouts
           WHERE environment = $1 AND payee_id = $2 AND status = ANY($3::text[])) AS in_flight,
         (SELECT COALESCE(sum(net), 0) FROM shared_payment.payouts
           WHERE environment = $1 AND payee_id = $2 AND status = 'paid' AND created_at >= $4) AS paid_week
       FROM allocations`,
      [environment, payeeId, IN_FLIGHT, manilaWeekStart(now), now, DEFAULT_PAYOUT_POLICY.settlementHoldDays]);
    const row = result.rows[0];
    return { awaitingPayment: Number(row.awaiting), held: Number(row.held), settling: Number(row.settling), available: Number(row.available),
      inFlight: Number(row.in_flight), paidThisWeek: Number(row.paid_week) };
  }

  async listPayouts(environment: Environment, projectId: string, query: PageQuery & { payeeId?: string; status?: PayoutStatus }) {
    const after = decodeCursor(query.cursor);
    const limit = pageLimit(query.limit);
    const result = await this.pool.query(
      `SELECT ${PAYOUT_COLUMNS} FROM shared_payment.payouts
        WHERE environment = $1 AND project_id = $2 AND ($3::text IS NULL OR payee_id = $3) AND ($4::text IS NULL OR status = $4)
          AND ($5::timestamptz IS NULL OR (created_at, id) < ($5::timestamptz, $6::text))
        ORDER BY created_at DESC, id DESC LIMIT $7`,
      [environment, projectId, query.payeeId ?? null, query.status ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1]);
    return paged(result.rows.map(payoutRow), limit);
  }

  async getPayout(environment: Environment, projectId: string, payoutId: string) {
    const result = await this.pool.query(
      `SELECT ${PAYOUT_COLUMNS} FROM shared_payment.payouts WHERE environment = $1 AND project_id = $2 AND id = $3`,
      [environment, projectId, payoutId]);
    return result.rows[0] ? payoutRow(result.rows[0]) : null;
  }

  async saveSettings(environment: Environment, projectId: string, policy: PayoutPolicy, actor: string) {
    await this.pool.query(
      `INSERT INTO shared_payment.project_payout_settings (environment, project_id, schedule_weekday, schedule_hour, immediate,
         threshold_centavos, on_demand_minimum, on_demand_daily_cap, scheduled_fee_bearer, cash_out_fee_bearer, minimum_payout,
         transfer_fee, updated_by, settlement_hold_days, require_payee_verification, skip_test_hold, testing_max)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (environment, project_id) DO UPDATE SET
         schedule_weekday = EXCLUDED.schedule_weekday, schedule_hour = EXCLUDED.schedule_hour, immediate = EXCLUDED.immediate,
         threshold_centavos = EXCLUDED.threshold_centavos, on_demand_minimum = EXCLUDED.on_demand_minimum,
         on_demand_daily_cap = EXCLUDED.on_demand_daily_cap, scheduled_fee_bearer = EXCLUDED.scheduled_fee_bearer,
         cash_out_fee_bearer = EXCLUDED.cash_out_fee_bearer, minimum_payout = EXCLUDED.minimum_payout,
         transfer_fee = EXCLUDED.transfer_fee, updated_by = EXCLUDED.updated_by, updated_at = now(),
         skip_test_hold = EXCLUDED.skip_test_hold, testing_max = EXCLUDED.testing_max,
         settlement_hold_days = EXCLUDED.settlement_hold_days, require_payee_verification = EXCLUDED.require_payee_verification`,
      [environment, projectId, policy.schedule?.weekday ?? null, policy.schedule?.hour ?? null, policy.immediate,
        policy.thresholdCentavos, policy.onDemand?.minimum ?? null, policy.onDemand?.dailyCap ?? null, policy.feeBearer.scheduled,
        policy.feeBearer.cashOut, policy.minimumPayout, policy.transferFee, actor, policy.settlementHoldDays, policy.requirePayeeVerification,
        policy.skipTestHold ?? false, policy.testingMax ?? null]);
    return this.getSettings(environment, projectId);
  }

  async payoutCounts(environment: Environment, projectId: string) {
    const result = await this.pool.query(
      `SELECT status, count(*)::int AS n FROM shared_payment.payouts WHERE environment = $1 AND project_id = $2 GROUP BY status`,
      [environment, projectId]);
    const counts = emptyCounts();
    for (const row of result.rows) counts[row.status as PayoutStatus] = row.n;
    return counts;
  }

  private async lockPayout(client: PoolClient, environment: Environment, payoutId: string): Promise<{ status: PayoutStatus }> {
    const result = await client.query(
      `SELECT status FROM shared_payment.payouts WHERE environment = $1 AND id = $2 FOR UPDATE`, [environment, payoutId]);
    if (!result.rows[0]) throw new PayMongoError('Payout not found', 404, 'PAYOUT_NOT_FOUND');
    return result.rows[0];
  }
}

async function voidClawbacks(client: Pick<PoolClient, 'query'>, allocationId: string): Promise<void> {
  await client.query(
    `UPDATE shared_payment.payee_adjustments SET voided_at = now(), updated_at = now()
      WHERE source_allocation_id = $1 AND payout_id IS NULL AND voided_at IS NULL`, [allocationId]);
}

export async function insertOutbox(client: Pick<PoolClient, 'query'>, environment: Environment, event: PayoutStoreEvent): Promise<void> {
  const eventKey = `${event.eventType}:${event.aggregateId}${event.aggregateVersion === undefined ? '' : `:${event.aggregateVersion}`}`;
  await client.query(
    `INSERT INTO shared_payment.payment_event_outbox
       (environment, provider, provider_event_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload,
        owner_tribe_id, project_id, consumer_service_id, reference_id)
     VALUES ($1, 'apicenter', $2, $3, $4, $5, $11, $6::jsonb, $7, $8, $9, $10)
     ON CONFLICT (environment, provider, provider_event_id) DO NOTHING`,
    [environment, eventKey, event.eventType, event.aggregateType, event.aggregateId,
      JSON.stringify({ ...event.payload, referenceId: event.referenceId, ownerTribeId: event.organizationId,
        ownerProjectId: event.projectId, consumerServiceId: event.consumerServiceId }),
      event.organizationId, event.projectId, event.consumerServiceId, event.referenceId, event.aggregateVersion ?? 1],
  );
}

function entryRow(row: { id: string; amount: string | number; created_at: Date | string }): PoolEntry {
  return { id: row.id, amount: Number(row.amount), createdAt: new Date(row.created_at).toISOString() };
}

export function payeeRow(row: Unchecked): Payee {
  return {
    id: row.id, projectId: row.project_id, externalRef: row.external_ref, legalName: row.legal_name, status: row.status,
    destination: row.destination ?? null,
    destinationHoldUntil: row.destination_hold_until ? new Date(row.destination_hold_until).toISOString() : null,
    verification: row.verified_at ? { verifiedBy: row.verified_by, verifiedAt: new Date(row.verified_at).toISOString(),
      method: row.verification_method, reference: row.verification_reference ?? null } : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function allocationRow(row: Unchecked): AllocationRecord {
  return {
    id: row.id, payeeId: row.payee_id, projectId: row.project_id, merchantAccountId: row.merchant_account_id,
    resourceType: row.resource_type, resourceId: row.resource_id, referenceId: row.reference_id, template: row.template,
    paymentId: row.payment_id, amount: Number(row.amount), grossAmount: Number(row.gross_amount), status: row.status,
    payoutId: row.payout_id, createdAt: new Date(row.created_at).toISOString(),
  };
}

export function payoutRow(row: Unchecked): PayoutRecord {
  return {
    id: row.id, payeeId: row.payee_id, projectId: row.project_id, merchantAccountId: row.merchant_account_id,
    gross: Number(row.gross), fee: Number(row.fee), net: Number(row.net), trigger: row.trigger, status: row.status,
    failureCode: row.failure_code ?? null, createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
