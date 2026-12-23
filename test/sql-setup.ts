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
  /**
   * Whether an index of paths ends with the key column: the databases that keep no primary key in
   * an index (PostgreSQL, Oracle). The others end every index with it themselves.
   */
  readonly hasKeyInIndex: boolean;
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

    test('[record-t67] an index and the statements of a find write the same expressions of a path, from one place', async () => {
      const { store, sent } = await recorded('keyed');
      const items = store.collection('items');
      const column = store.dialect.quote('value');
      const paths = ['state', 'meta.n'] as const;
      // The keys of a path as an index holds them, and as a statement over `d` writes them.
      const indexed = (path: string): readonly string[] =>
        store.dialect.builder(column, true).keys(path);
      const queried = (path: string): readonly string[] =>
        store.dialect.builder(`d.${column}`).keys(path);
      await items.ensureIndex({ name: 'ix_items_state_n', fields: [...paths] });
      const definition = sent.splice(0).join('\n');
      await items.find({
        where: [{ path: 'state', op: 'eq', values: ['x'] }],
        orderBy: [{ path: 'meta.n', direction: 'asc' }],
        limit: 5,
      });
      const [statement = ''] = sent.splice(0);
      const where = statement.slice(statement.indexOf(' WHERE '), statement.indexOf(' ORDER BY '));
      const order = statement.slice(statement.indexOf(' ORDER BY '));
      for (const path of paths) {
        assert.ok(indexed(path).length > 0, path);
        // The same text, but for the record the statement reads it of.
        assert.deepEqual(
          queried(path),
          indexed(path).map((k) => k.split(column).join(`d.${column}`)),
        );
        for (const key of indexed(path)) {
          assert.ok(definition.includes(key), `${path}: ${key}\n${definition}`);
        }
      }
      // The equality compares every key of its path, the order sorts by every key of its own.
      for (const key of queried('state')) {
        assert.ok(where.includes(key), `${key}\n${where}`);
      }
      for (const key of queried('meta.n')) {
        assert.ok(order.includes(key), `${key}\n${order}`);
      }
      // A descending order sorts by the same keys.
      await items.find({ orderBy: [{ path: 'meta.n', direction: 'desc' }] });
      const [descending = ''] = sent.splice(0);
      for (const key of queried('meta.n')) {
        assert.ok(descending.includes(key), `${key}\n${descending}`);
      }
    });

    test('[record-t69] an index of paths ends with the key where the database keeps none in it; a unique index never', async () => {
      const { store, sent } = await recorded('tailed');
      const items = store.collection('items');
      const key = store.dialect.quote('key');
      await items.ensureIndex({ name: 'ix_items_state_n', fields: ['state', 'n'] });
      const plain = sent.splice(0).join('\n');
      assert.ok(plain.length > 0);
      assert.equal(plain.includes(`, ${key})`), target.hasKeyInIndex, plain);
      if (!target.hasKeyInIndex) {
        assert.equal(count(plain, key), 0, plain);
      }
      if (target.hasUniqueIndexes) {
        // One field or several: the key would make every record unique.
        await items.ensureIndex({ name: 'ux_items_code', fields: ['code'], unique: true });
        await items.ensureIndex({ name: 'ux_items_a_b', fields: ['a', 'b'], unique: true });
        const unique = sent.splice(0).join('\n');
        assert.match(unique, /UNIQUE/);
        assert.equal(count(unique, key), 0, unique);
      }
    });

    test('[entity-t82] a schema is an identifier', () => {
      assert.throws(() => create('bad').schema('a-b').attach(), DeveloperError);
      assert.equal(create('own').schema('docs').attach().collection('x').table, target.tables[1]);
    });
  });
}
