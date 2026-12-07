// The setup tests every SQL record store runs without a server.
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { container, DeveloperError, token } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores } from '@leyyo/record';
import type { SqlRecordStore } from '@leyyo/record-sql';

/** The setup of a SQL record store, as the suite drives it. */
interface SqlStoreSetupLike {
  database(ref: never): SqlStoreSetupLike;
  schema(schema: string): SqlStoreSetupLike;
  attach(): SqlRecordStore;
}

/** What the suite needs of a driver. */
export interface SqlSetupTarget {
  /** The driver's role: `postgres`. */
  readonly role: string;
  /** `XRecordStore.create(name)`. */
  readonly create: (name: string) => SqlStoreSetupLike;
  /** The quoted table `items`, and `x` in the schema `docs`: `"items"` and `"docs"."x"`. */
  readonly tables: readonly [string, string];
  /** Whether the dialect has unique indexes. */
  readonly hasUniqueIndexes: boolean;
  /** Forgets the databases of `@leyyo/sql` after each test: `sqls.$testReset()`. */
  readonly resetDatabases: () => void;
}

/** The setup tests of a SQL record store without a server. */
export function sqlSetupSuite(target: SqlSetupTarget): void {
  const { create } = target;
  describe('setup without a server', () => {
    afterEach(() => {
      recordStores.$testReset();
      target.resetDatabases();
    });

    test('[entity-t80] the database is not there before connecting', () => {
      const store = create('early').attach();
      assert.equal(store.isConnected, false);
      assert.throws(() => store.native, DeveloperError);
      assert.equal(store.collection('items').table, target.tables[0]);
      testMatch.same(store.capabilities, {
        hasUniqueIndexes: target.hasUniqueIndexes,
        hasTransactions: true,
      });
    });

    test('[entity-t81] a missing name or a token of something else is a developer error', async () => {
      assert.equal(
        await testTool.rejectionCodeOf(() =>
          create('none')
            .database('missing' as never)
            .attach()
            .connect(),
        ),
        'leyyo.sql.not-found',
      );
      const key = token<object>(`test.entity.${target.role}.NotADatabase`);
      container.provide(key, { useValue: {} });
      assert.equal(
        await testTool.rejectionCodeOf(() =>
          create('wrong')
            .database(key as never)
            .attach()
            .connect(),
        ),
        'leyyo.record.store.wrong-connection',
      );
    });

    test('[entity-t754] connect opens the database and sends no statement: no table, no index', async () => {
      const calls: string[] = [];
      const database = {
        isConnected: false,
        connectionScope: 'process',
        connect(): Promise<void> {
          calls.push('connect');
          database.isConnected = true;
          return Promise.resolve();
        },
        execute(sql: string): Promise<never> {
          calls.push(sql);
          return Promise.reject(new Error('no statement expected'));
        },
        transaction(): Promise<never> {
          calls.push('transaction');
          return Promise.reject(new Error('no transaction expected'));
        },
      };
      const store = create('lazy').attach();
      // The database of the setup, without a server: what the store asks of it is recorded.
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      assert.equal(store.isConnected, true);
      testMatch.same(calls, ['connect']);
    });

    test('[entity-t82] a schema is an identifier', () => {
      assert.throws(() => create('bad').schema('a-b').attach(), DeveloperError);
      assert.equal(create('own').schema('docs').attach().collection('x').table, target.tables[1]);
    });
  });
}
