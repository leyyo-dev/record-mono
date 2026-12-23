// The race tests every SQL record store with several connections runs on its database.
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import type { StoreIndex } from '@leyyo/record';
import type { SqlRecordStore } from '@leyyo/record-sql';

/** Stores on connections of their own, over one database. */
interface SqlRaceStores {
  readonly stores: readonly SqlRecordStore[];
  /** Drops what the test made and closes the databases. */
  readonly dispose: () => Promise<void>;
}

/** What the suite needs of a driver. */
export interface SqlRaceTarget {
  /**
   * Connects `count` stores, each on a database connection of its own, as pods that start
   * together have. `name` is the schema of all of them; one the store makes itself
   * (`SqlDialect.createSchema`) is left to the stores.
   */
  readonly open: (name: string, count: number) => Promise<SqlRaceStores>;
}

const STORES = 4;
const ROUNDS = 6;

/** The race tests of a SQL record store (scheduler-375). */
export function sqlRaceSuite(target: SqlRaceTarget): void {
  describe('creations at once', () => {
    test('[record-t96] stores that create the same schema, table and indexes at once all succeed, and each finds them as declared', async () => {
      const { stores, dispose } = await target.open(`race_${String(Date.now())}`, STORES);
      try {
        for (let round = 0; round < ROUNDS; round++) {
          const table = `jobs_${String(round)}`;
          const indexes: readonly StoreIndex[] = [
            { name: `ix_${table}_due`, fields: ['state', 'dueAtMs'] },
            { name: `ix_${table}_owner`, fields: ['owner'] },
          ];
          const results = await Promise.allSettled(
            stores.map(async (store) => {
              const collection = store.collection(table);
              await collection.ensureCollection();
              for (const index of indexes) {
                await collection.ensureIndex(index);
              }
            }),
          );
          assert.deepEqual(
            results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : [])),
            [],
          );
          for (const store of stores) {
            const state = await store.collection(table).inspect(indexes);
            testMatch.like(state, { hasCollection: true, changed: [] });
            const made = new Set(state?.indexes);
            assert.ok(indexes.every((i) => made.has(i.name)));
          }
        }
      } finally {
        await dispose();
      }
    }, 120_000);
  });
}
