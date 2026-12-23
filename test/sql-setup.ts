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
  /** The key as the last order term of a paged query: `d."key" ASC`. */
  readonly keyOrder: string;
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

    /** A connected store on a database that records its statements and answers no rows. */
    const recorded = async (name: string): Promise<{ store: SqlRecordStore; sent: string[] }> => {
      const sent: string[] = [];
      const database = {
        isConnected: true,
        connectionScope: 'process',
        connect: (): Promise<void> => Promise.resolve(),
        // What SQLite registers its functions on.
        native: { function: (): void => undefined },
        execute(sql: string): Promise<{ rows: never[]; affected: number }> {
          sent.push(sql);
          return Promise.resolve({ rows: [], affected: 0 });
        },
      };
      const store = create(name).attach();
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      return { store, sent };
    };
    const count = (text: string, part: string): number => text.split(part).length - 1;

    test('[record-t62] an ordered find with a window ends its order with the key, once; no order or no window adds none', async () => {
      const { store, sent } = await recorded('paged');
      const items = store.collection('items');
      const orderBy = [{ path: 'rank', direction: 'desc' }] as const;
      const key = target.keyOrder;
      // Ordered, with a limit, an offset or both: the key is the last term.
      await items.find({ orderBy, limit: 5 });
      await items.find({ orderBy, offset: 5 });
      await items.find({ orderBy, limit: 5, offset: 10 });
      for (const statement of sent.splice(0)) {
        assert.match(statement, / ORDER BY .+ DESC.*, /);
        assert.equal(count(statement, key), 1, statement);
        const order = statement.slice(statement.indexOf(' ORDER BY '));
        assert.ok(order.replace(/ (LIMIT|OFFSET|FETCH) .*$/, '').endsWith(`, ${key}`), statement);
      }
      // Two paths: the key follows both.
      await items.find({ orderBy: [...orderBy, { path: 'name', direction: 'asc' }], limit: 5 });
      assert.equal(count(sent.splice(0)[0] ?? '', `, ${key}`), 1);
      // No window, or no order (with a window or without): no key, so no sort is added.
      await items.find({ orderBy });
      await items.find({ limit: 5 });
      await items.find({ limit: 5, offset: 0 });
      await items.find({ offset: 5 });
      await items.find({});
      for (const statement of sent.splice(0)) {
        assert.equal(count(statement, key), 0, statement);
      }
    });

    test('[record-t63] groups with an ordered window end their order with the group keys the order does not name', async () => {
      const { store, sent } = await recorded('grouped');
      const items = store.collection('items');
      const query = {
        groupBy: ['brand', 'color'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
      } as const;
      const order = (): string => {
        // The page comes first, the count of the groups second.
        const [page] = sent.splice(0);
        const at = page?.lastIndexOf(' ORDER BY ') ?? -1;
        return at === -1 ? '' : (page ?? '').slice(at).replace(/ (LIMIT|OFFSET|FETCH) .*$/, '');
      };
      await items.aggregate({ ...query, orderBy: [{ by: 'total', direction: 'desc' }], limit: 3 });
      assert.match(order(), /^ ORDER BY a0 DESC[^,]*, g0 ASC[^,]*, g1 ASC[^,]*$/);
      // A group key the order names gets no second term.
      await items.aggregate({ ...query, orderBy: [{ by: 'color', direction: 'desc' }], offset: 3 });
      assert.match(order(), /^ ORDER BY g1 DESC[^,]*, g0 ASC[^,]*$/);
      // No window: the order as it was given; no order: none added.
      await items.aggregate({ ...query, orderBy: [{ by: 'total', direction: 'desc' }] });
      assert.match(order(), /^ ORDER BY a0 DESC[^,]*$/);
      await items.aggregate({ ...query, limit: 3, offset: 3 });
      assert.doesNotMatch(order(), /g0|g1/);
    });

    test('[entity-t82] a schema is an identifier', () => {
      assert.throws(() => create('bad').schema('a-b').attach(), DeveloperError);
      assert.equal(create('own').schema('docs').attach().collection('x').table, target.tables[1]);
    });
  });
}
