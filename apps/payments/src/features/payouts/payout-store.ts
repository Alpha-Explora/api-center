import type { Pool } from 'pg';
import { MemoryPayoutStore } from './memory-payout-store';
import type { PayoutStore } from './payout-store-model';
import { PostgresPayoutStore } from './postgres-payout-store';

export * from './payout-store-model';
export { MemoryPayoutStore } from './memory-payout-store';
export { PostgresPayoutStore, allocationRow, insertOutbox, payeeRow, payoutRow } from './postgres-payout-store';

export function createPayoutStore(pool?: Pool, clock?: () => Date): PayoutStore {
  return pool ? new PostgresPayoutStore(pool, clock) : new MemoryPayoutStore(clock);
}
