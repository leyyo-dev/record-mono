// The race tests every SQL record store with several connections runs on its database.
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { RecordCollection, type StoreIndex } from '@leyyo/record';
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

  describe('insertMany at once', () => {
    test('[record-t107] writers of other keys in an empty table, and of the same keys in the opposite order, all succeed and each key is inserted once', async () => {
      if (!config.isLoaded) {
        config.load({ sources: [testTool.source({})] });
      }
      const { stores, dispose } = await target.open(`many_${String(Date.now())}`, STORES);
      try {
        const collections = stores.map((store) =>
          RecordCollection.define<{ n: number }>({
            namespace: 'race',
            name: 'many',
            store: store.name,
          }),
        );
        await collections[0]?.ensure();
        for (let round = 0; round < ROUNDS; round++) {
          const own = await Promise.allSettled(
            collections.map((c, writer) =>
              c.insertMany(
                Array.from({ length: 10 }, (_v, i) => ({
                  key: `${randomUUID()}:${String(writer)}`,
                  value: { n: i },
                })),
              ),
            ),
          );
          const keys = Array.from({ length: 10 }, (_v, i) => `${String(round)}:${String(i)}`);
          const shared = await Promise.allSettled(
            collections.map((c, writer) =>
              c.insertMany(
                (writer % 2 === 0 ? keys : keys.toReversed()).map((key) => ({
                  key,
                  value: { n: writer },
                })),
              ),
            ),
          );
          assert.deepEqual(
            [...own, ...shared].flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : [])),
            [],
          );
          const inserted = shared.flatMap((r) =>
            r.status === 'fulfilled' ? r.value.filter((i) => i.isInserted) : [],
          );
          assert.equal(inserted.length, keys.length);
        }
      } finally {
        await dispose();
      }
    }, 120_000);
  });
}
