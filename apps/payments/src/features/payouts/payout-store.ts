// Payout ledger storage. Two implementations with one contract (payout-store-model.ts): Postgres for
// deployed runtimes (postgres-payout-store.ts) and an in-memory store for mock mode and unit tests
// (memory-payout-store.ts). Every state change goes through the ledger's transition tables.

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
