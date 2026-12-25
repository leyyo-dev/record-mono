// The setup tests every SQL record store runs without a server.
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { container, DeveloperError, token } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, StoreAbortedError, type StoreIndex } from '@leyyo/record';
import type { SqlDialect, SqlRecordStore } from '@leyyo/record-sql';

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
  /**
   * The key as the last order term of a query whose last path is ascending: `d."key" ASC`; after
   * a descending one it is the same with `DESC`.
   */
  readonly keyOrder: string;
  /**
   * Whether an index of paths ends with the key column: the databases that keep no primary key in
   * an index (PostgreSQL, Oracle). The others end every index with it themselves.
   */
  readonly hasKeyInIndex: boolean;
  /** Whether the dialect has unique indexes. */
  readonly hasUniqueIndexes: boolean;
  /**
   * The detail of an index of `schemaQuery`, as the catalog of the database answers it for an
   * index the store made of these fields (`unique` as declared, no conditions): what
   * `isCurrentIndex` reads.
   */
  readonly indexDetail: (index: StoreIndex, dialect: SqlDialect) => unknown;
  /**
   * Whether the catalog tells the paths of an index, so a field list of the same length with
   * other paths, or the same paths in another order, is told too; else only its length is
   * (Oracle keeps the expressions of an index where one statement cannot read them).
   */
  readonly hasIndexPaths: boolean;
  /**
   * The error of the driver for a row that does not fit the memory of a sort, when the database
   * has one and the dialect reads again in two steps (`SqlDialect.deferred`): MySQL.
   */
  readonly sortOverflow?: () => unknown;
  /**
   * The errors of the database, as `@leyyo/sql` gives them, for a creation that lost to another
   * session's (`SqlDialect.isCreateRace`); none where the database checks and creates in one step.
   */
  readonly createRaces?: readonly (() => unknown)[];
  /** Forgets the databases of `@leyyo/sql` after each test: `sqls.$testReset()`. */
  readonly resetDatabases: () => void;
}

/** The setup tests of a SQL record store without a server. */
export function sqlSetupSuite(target: SqlSetupTarget): void {
  const { create } = target;
  // The key after a descending last path.
  const keyOrderDesc = target.keyOrder.replace(/ ASC$/, ' DESC');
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
        activeTransaction: () => undefined,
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

    /**
     * A connected store on a database that records its statements (and their parameters) and
     * answers the rows given, none by default.
     */
    const recorded = async (
      name: string,
      rows: readonly Record<string, unknown>[] = [],
    ): Promise<{ store: SqlRecordStore; sent: string[]; bound: unknown[][] }> => {
      const sent: string[] = [];
      const bound: unknown[][] = [];
      const database = {
        isConnected: true,
        activeTransaction: () => undefined,
        connectionScope: 'process',
        connect: (): Promise<void> => Promise.resolve(),
        // What SQLite registers its functions on.
        native: { function: (): void => undefined },
        execute(
          sql: string,
          params: unknown[] = [],
        ): Promise<{ rows: readonly Record<string, unknown>[]; affected: number }> {
          sent.push(sql);
          bound.push(params);
          return Promise.resolve({ rows, affected: 0 });
        },
      };
      const store = create(name).attach();
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      return { store, sent, bound };
    };
    const count = (text: string, part: string): number => text.split(part).length - 1;

    test('[record-t62] an ordered find ends its order with the key, once, in the direction of its last path, with a window or without; no order adds none', async () => {
      const { store, sent } = await recorded('paged');
      const items = store.collection('items');
      const orderBy = [{ path: 'rank', direction: 'desc' }] as const;
      // The key runs with the last path: descending here, so an index read backward gives it.
      const key = keyOrderDesc;
      assert.notEqual(key, target.keyOrder);
      // Ordered, with a limit, an offset, both or neither: the key is the last term.
      await items.find({ orderBy });
      await items.find({ orderBy, limit: 5 });
      await items.find({ orderBy, offset: 5 });
      await items.find({ orderBy, limit: 5, offset: 10 });
      for (const statement of sent.splice(0)) {
        assert.match(statement, / ORDER BY .+ DESC.*, /);
        assert.equal(count(statement, key), 1, statement);
        const order = statement.slice(statement.indexOf(' ORDER BY '));
        assert.ok(order.replace(/ (LIMIT|OFFSET|FETCH) .*$/, '').endsWith(`, ${key}`), statement);
      }
      // Two paths: the key follows both, in the direction of the last one.
      await items.find({ orderBy: [...orderBy, { path: 'name', direction: 'asc' }], limit: 5 });
      const [mixed = ''] = sent.splice(0);
      assert.equal(count(mixed, `, ${target.keyOrder}`), 1);
      assert.equal(count(mixed, `, ${key}`), 0);
      // An ascending order ends with the key ascending.
      await items.find({ orderBy: [{ path: 'rank', direction: 'asc' }], limit: 5 });
      const [ascending = ''] = sent.splice(0);
      assert.equal(count(ascending, `, ${target.keyOrder}`), 1);
      assert.equal(count(ascending, `, ${key}`), 0);
      // No order, with a window or without: no key, so no sort is added.
      await items.find({ limit: 5 });
      await items.find({ limit: 5, offset: 0 });
      await items.find({ offset: 5 });
      await items.find({});
      for (const statement of sent.splice(0)) {
        assert.equal(count(statement, key) + count(statement, target.keyOrder), 0, statement);
      }
    });

    test('[record-t63] groups read with an order, a limit or an offset end their order with the group keys the order does not name', async () => {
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
      // An order without a window: the group keys end it all the same (the rule of @leyyo/document).
      await items.aggregate({ ...query, orderBy: [{ by: 'total', direction: 'desc' }] });
      assert.match(order(), /^ ORDER BY a0 DESC[^,]*, g0 ASC[^,]*, g1 ASC[^,]*$/);
      // A window without an order: the group keys are its order.
      await items.aggregate({ ...query, limit: 3, offset: 3 });
      assert.match(order(), /^ ORDER BY g0 ASC[^,]*, g1 ASC[^,]*$/);
      await items.aggregate({ ...query, limit: 3 });
      assert.match(order(), /^ ORDER BY g0 ASC[^,]*, g1 ASC[^,]*$/);
      // Neither an order nor a window: no order is promised, none is added.
      await items.aggregate(query);
      assert.doesNotMatch(order(), /g0|g1/);
    });

    test('[record-t83] an ordered find whose sort fails on a row too big for it is read again in two steps: the keys sorted alone, then the rows; no other error and no other dialect reads twice', async () => {
      const sent: string[] = [];
      const bound: unknown[][] = [];
      let failures: unknown[] = [];
      const database = {
        isConnected: true,
        activeTransaction: () => undefined,
        connectionScope: 'process',
        connect: (): Promise<void> => Promise.resolve(),
        native: { function: (): void => undefined },
        // The error of the driver, as it is.
        mapError: (e: unknown): unknown => e,
        execute(
          sql: string,
          params: unknown[] = [],
        ): Promise<{ rows: readonly Record<string, unknown>[]; affected: number }> {
          sent.push(sql);
          bound.push(params);
          const [failure] = failures.splice(0, 1);
          return failure === undefined
            ? Promise.resolve({ rows: [], affected: 0 })
            : // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the error of a driver, as the target gives it
              Promise.reject(failure);
        },
      };
      const store = create('deferred').attach();
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      const items = store.collection('items');
      const d = store.dialect;
      const query = {
        where: [{ path: 'state', op: 'eq', values: ['x'] }],
        orderBy: [
          { path: 'rank', direction: 'desc' },
          { path: 'name', direction: 'asc' },
        ],
        limit: 5,
        offset: 10,
      } as const;
      // An error that is no sort overflow is thrown as it came, after one statement.
      const other = new Error('other');
      assert.equal(d.isSortOverflow(other), false);
      failures = [other];
      await assert.rejects(() => items.find(query));
      assert.equal(sent.splice(0).length, 1);
      bound.length = 0;
      if (target.sortOverflow === undefined) {
        // The database sorts big values by reference or spills them: one plain statement.
        assert.equal(Reflect.get(d, 'deferred'), undefined);
        return;
      }
      const overflow = target.sortOverflow();
      assert.equal(d.isSortOverflow(overflow), true);
      assert.ok(d.deferred !== undefined);
      failures = [overflow];
      assert.deepEqual(await items.find(query), []);
      const [plain = '', deferred = ''] = sent.splice(0);
      // The first try is the plain statement: the one an index answers without a sort.
      assert.ok(plain.endsWith(`, ${target.keyOrder} LIMIT 5 OFFSET 10`), plain);
      // The second sorts a derived table of the key and the order keys, which reads no order
      // itself, and joins the rows to it: the same conditions, the same parameters.
      const table = target.tables[0];
      const keysOf = [...d.builder(`d.${d.quote('value')}`).keys('rank')];
      const inner = deferred.slice(deferred.indexOf('(SELECT '), deferred.indexOf(') s '));
      assert.ok(inner.startsWith(`(SELECT d.${d.quote('key')} AS k, ${keysOf[0] ?? ''} AS o0, `));
      assert.equal(count(inner, ' ORDER BY '), 0, deferred);
      assert.equal(count(deferred, ` FROM ${table} d`), 1, deferred);
      assert.equal(count(deferred, ` ${table} d ON d.${d.quote('key')} = s.k `), 1, deferred);
      const terms = keysOf.length;
      const order = [
        ...Array.from({ length: terms }, (_v, i) => `s.o${String(i)} DESC`),
        ...Array.from({ length: terms }, (_v, i) => `s.o${String(terms + i)} ASC`),
        's.k ASC',
      ].join(', ');
      assert.ok(deferred.endsWith(` ORDER BY ${order} LIMIT 5 OFFSET 10`), deferred);
      assert.deepEqual(bound[1], bound[0]);
      // Without an order nothing is sorted, so nothing is read again.
      failures = [overflow];
      await assert.rejects(() => items.find({ where: query.where, limit: 5 }));
      assert.equal(sent.splice(0).length, 1);
      // The second try failing is the failure of the find (another shape: the one above is
      // remembered, record-t89).
      failures = [overflow, overflow];
      await assert.rejects(() => items.find({ ...query, where: [] }));
      assert.equal(sent.splice(0).length, 2);
      // After a descending last path the key of the second statement is descending too.
      failures = [overflow];
      await items.find({ orderBy: [{ path: 'rank', direction: 'desc' }], limit: 5 });
      assert.ok((sent.splice(0)[1] ?? '').endsWith(', s.k DESC LIMIT 5'));
    });

    test('[record-t95] a table or an index whose creation lost to another session, or was stopped as a deadlock, is created again by the same statement, 5 times at most; any other error is thrown after one', async () => {
      const sent: string[] = [];
      let failures: unknown[] = [];
      const database = {
        isConnected: true,
        activeTransaction: () => undefined,
        connectionScope: 'process',
        connect: (): Promise<void> => Promise.resolve(),
        native: { function: (): void => undefined },
        mapError: (e: unknown): unknown => e,
        execute(sql: string): Promise<{ rows: readonly never[]; affected: number }> {
          sent.push(sql);
          const [failure] = failures.splice(0, 1);
          return failure === undefined
            ? Promise.resolve({ rows: [], affected: 0 })
            : // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the error of a driver, as the target gives it
              Promise.reject(failure);
        },
      };
      const store = create('race').attach();
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      const items = store.collection('items');
      const creations = [
        () => items.ensureCollection(),
        () => items.ensureIndex({ name: 'ix_items_state', fields: ['state', 'n'] }),
      ];
      const races = [
        ...(target.createRaces ?? []),
        // What the store makes of the database's deadlock error (record-t93).
        () => new StoreAbortedError({ connection: 'race', op: 'ensure' }),
      ];
      for (const creation of creations) {
        await creation();
        const plain = sent.splice(0);
        const [first = ''] = plain;
        for (const race of races) {
          failures = [race()];
          await creation();
          // The statement that lost goes again as it was, then the rest as always.
          assert.deepEqual(sent.splice(0), [first, ...plain]);
          failures = Array.from({ length: 6 }, race);
          await assert.rejects(creation);
          assert.deepEqual(
            sent.splice(0),
            Array.from({ length: 5 }, () => first),
          );
        }
        failures = [new Error('other')];
        await assert.rejects(creation);
        assert.deepEqual(sent.splice(0), [first]);
        failures = [];
      }
    });

    test('[record-t89] a read whose sort failed is remembered by its shape: its next reads go in two steps at once, the plain statement is tried again after 64 of them, and an index made on the table forgets it', async () => {
      const sent: string[] = [];
      let failures: unknown[] = [];
      const database = {
        isConnected: true,
        activeTransaction: () => undefined,
        connectionScope: 'process',
        connect: (): Promise<void> => Promise.resolve(),
        native: { function: (): void => undefined },
        mapError: (e: unknown): unknown => e,
        execute(
          sql: string,
        ): Promise<{ rows: readonly Record<string, unknown>[]; affected: number }> {
          sent.push(sql);
          const [failure] = failures.splice(0, 1);
          return failure === undefined
            ? Promise.resolve({ rows: [], affected: 0 })
            : // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the error of a driver, as the target gives it
              Promise.reject(failure);
        },
      };
      const store = create('remembered').attach();
      Object.defineProperty(store, 'connection', { get: () => database });
      await store.connect();
      const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
      const where = [{ path: 'state', op: 'eq', values: ['x'] }] as const;
      const isDeferred = (statement: string | undefined): boolean =>
        (statement ?? '').includes(' s.k ');
      if (target.sortOverflow === undefined) {
        // A dialect without the two steps remembers nothing.
        assert.equal(store.deferring.take(store.collection('items').table, 'x'), false);
        return;
      }
      const overflow = target.sortOverflow();
      // The first page pays the failed try: the plain statement, then the two steps.
      failures = [overflow];
      await store.collection('items').find({ where, orderBy, limit: 5 });
      assert.deepEqual(sent.splice(0).map(isDeferred), [false, true]);
      // The next pages of the read (another collection object, a place, another window) are
      // sent in two steps at once.
      await store.collection('items').find({
        where,
        orderBy,
        limit: 9,
        after: { values: [3], key: 'k' },
      });
      await store.collection('items').find({ where, orderBy });
      assert.deepEqual(sent.splice(0).map(isDeferred), [true, true]);
      // Another order, other conditions or another table are another shape: the plain statement.
      await store.collection('items').find({ where, orderBy: [{ path: 'n', direction: 'asc' }] });
      await store.collection('items').find({ orderBy });
      await store.collection('others').find({ where, orderBy });
      assert.deepEqual(sent.splice(0).map(isDeferred), [false, false, false]);
      // After 64 reads in two steps the plain statement is tried once more; failing again, it
      // is remembered for the next 64.
      for (let read = 2; read < 64; read++) {
        await store.collection('items').find({ where, orderBy });
      }
      assert.ok(sent.splice(0).every(isDeferred));
      failures = [overflow];
      await store.collection('items').find({ where, orderBy });
      assert.deepEqual(sent.splice(0).map(isDeferred), [false, true]);
      await store.collection('items').find({ where, orderBy });
      assert.deepEqual(sent.splice(0).map(isDeferred), [true]);
      // An index made on the table forgets its shapes: the next read is the plain statement,
      // and answered, it stays so.
      await store
        .collection('items')
        .ensureIndex({ name: 'ix_state_rank', fields: ['state', 'rank'] });
      sent.length = 0;
      await store.collection('items').find({ where, orderBy });
      await store.collection('items').find({ where, orderBy });
      assert.deepEqual(sent.splice(0).map(isDeferred), [false, false]);
      // The memory is bounded: of 65 shapes the oldest is forgotten.
      const { table } = store.collection('items');
      for (let shape = 0; shape < 65; shape++) {
        store.deferring.add(table, `shape ${String(shape)}`);
      }
      assert.equal(store.deferring.take(table, 'shape 0'), false);
      assert.equal(store.deferring.take(table, 'shape 1'), true);
      assert.equal(store.deferring.take(table, 'shape 64'), true);
    });

    test('[record-t76] a page by after compares the keys the order sorts by and the key column last, its parameters in the order of the text', async () => {
      const { store, sent, bound } = await recorded('sought');
      const items = store.collection('items');
      const d = store.dialect;
      const column = d.quote('value');
      const keyColumn = `d.${d.quote('key')}`;
      const queried = (path: string): readonly string[] => d.builder(`d.${column}`).keys(path);
      // How many parameters the text names: every `?`, or the numbered ones.
      const named = (statement: string): number =>
        d.placeholder(1) === '?'
          ? count(statement, '?')
          : new Set(statement.match(/(\$|:|@p|\?)\d+/g) ?? []).size;
      const orderBy = [
        { path: 'rank', direction: 'asc' },
        { path: 'meta.n', direction: 'desc' },
      ] as const;
      await items.find({
        where: [{ path: 'state', op: 'eq', values: ['x'] }],
        orderBy,
        limit: 5,
        after: { values: [7, 'b'], key: 'k:9' },
      });
      const [statement = ''] = sent.splice(0);
      const [params = []] = bound.splice(0);
      const where = statement.slice(statement.indexOf(' WHERE '), statement.indexOf(' ORDER BY '));
      // The condition stands on the keys the order sorts by, and ends with the key column.
      for (const key of [...queried('rank'), ...queried('meta.n')]) {
        assert.ok(count(where, key) > 1, `${key}\n${where}`);
      }
      // The key runs with the last path, descending here: the rows after the place have a
      // smaller key.
      assert.match(where, new RegExp(`${keyColumn.replace(/[.[\]]/g, '\\$&')} < \\S+\\)\\)$`));
      assert.equal(count(where, `${keyColumn} < `), 1);
      assert.equal(count(where, `${keyColumn} > `), 0);
      // The order of the statement is the one it had: the paths, then the key.
      assert.ok(
        statement
          .slice(statement.indexOf(' ORDER BY '))
          .replace(/ (LIMIT|OFFSET|FETCH) .*$/, '')
          .endsWith(`, ${keyOrderDesc}`),
        statement,
      );
      // Every parameter the text names is bound, in its order: the values of the place as JSON,
      // the key last.
      assert.equal(named(statement), params.length, statement);
      assert.equal(params.at(-1), 'k:9');
      const places = params.filter((p) => typeof p === 'string' && p.startsWith('{"v":'));
      assert.deepEqual([...new Set(places)], ['{"v":7}', '{"v":"b"}']);
      assert.ok(places.indexOf('{"v":7}') < places.indexOf('{"v":"b"}'));
      // A missing value of the place is no parameter: its first key is NULL.
      await items.find({ orderBy, limit: 5, after: { values: [undefined, null], key: 'k:9' } });
      const [missing = ''] = sent.splice(0);
      const [missingParams = []] = bound.splice(0);
      const [rank = ''] = queried('rank');
      assert.ok(missing.includes(`${rank} IS NULL`), missing);
      assert.ok(missing.includes(`${rank} IS NOT NULL`), missing);
      assert.equal(named(missing), missingParams.length, missing);
      assert.deepEqual(
        [...new Set(missingParams.filter((p) => typeof p === 'string' && p.startsWith('{"v":')))],
        ['{"v":null}'],
      );
      // Without an after no such condition is written.
      await items.find({ orderBy, limit: 5 });
      assert.equal(count(sent.splice(0)[0] ?? '', `${keyColumn} < `), 0);
      // An ascending last path: the rows after the place have a greater key.
      const ascending = [{ path: 'rank', direction: 'asc' }] as const;
      await items.find({ orderBy: ascending, limit: 5, after: { values: [7], key: 'k:9' } });
      const [forward = ''] = sent.splice(0);
      assert.equal(count(forward, `${keyColumn} > `), 1);
      assert.ok(forward.replace(/ (LIMIT|OFFSET|FETCH) .*$/, '').endsWith(`, ${target.keyOrder}`));
    });

    test('[record-t88] a page after a value of a descending first path is read in two statements: the records that have the field, with a bound on its first key, then, only when they came short, the ones without it', async () => {
      const row = { key: 'k:1', value: {}, cas: 'c' };
      const { store, sent, bound } = await recorded('split', [row]);
      const items = store.collection('items');
      const d = store.dialect;
      const [rank = ''] = d.builder(`d.${d.quote('value')}`).keys('rank');
      const orderBy = [
        { path: 'rank', direction: 'desc' },
        { path: 'name', direction: 'asc' },
      ] as const;
      const where = [{ path: 'state', op: 'eq', values: ['x'] }] as const;
      const after = { values: [7, 'b'], key: 'k:9' };
      const conditions = (statement: string): string =>
        statement.slice(statement.indexOf(' WHERE '), statement.indexOf(' ORDER BY '));
      const order = (statement: string): string =>
        statement.slice(statement.indexOf(' ORDER BY ')).replace(/ (LIMIT|OFFSET|FETCH) .*$/, '');
      // A page that is full: one statement, of the records that have the field. The bound of
      // the first key stands before the branches, and no branch reads the records without it.
      testMatch.same(await items.find({ where, orderBy, limit: 1, after }), [row]);
      const [full = ''] = sent.splice(0, 1);
      assert.equal(sent.length, 0, sent.join('\n'));
      const fullWhere = conditions(full);
      const boundAt = Math.min(
        ...[`${rank} <= `, `${rank} >= `].map((b) => fullWhere.indexOf(b)).filter((i) => i > 0),
      );
      assert.ok(boundAt < fullWhere.indexOf(' AND (('), fullWhere);
      assert.equal(count(fullWhere, `${rank} IS NULL`), 0, fullWhere);
      const [fullParams = []] = bound.splice(0);
      // A page that comes short (here: no limit): the records without the field follow, in a
      // second statement of the same conditions and the same order, with no place in it.
      testMatch.same(await items.find({ where, orderBy, after }), [row, row]);
      const [valued = '', missing = ''] = sent.splice(0);
      assert.equal(conditions(valued), fullWhere);
      const matched = fullWhere.slice(0, boundAt - ' AND '.length);
      assert.equal(conditions(missing), `${matched} AND ${rank} IS NULL`);
      assert.equal(order(missing), order(valued));
      const [, missingParams = []] = bound.splice(0);
      assert.ok(missingParams.length < fullParams.length);
      assert.deepEqual(missingParams, fullParams.slice(0, missingParams.length));
      // With a limit the second statement asks only what is left of it.
      const two = store.collection('items');
      await two.find({ where, orderBy, limit: 3, after });
      const [, rest = ''] = sent.splice(0);
      assert.ok(conditions(rest).endsWith(`${rank} IS NULL`), rest);
      assert.notEqual(
        rest.slice(rest.indexOf(' ORDER BY ')),
        valued.slice(valued.indexOf(' ORDER BY ')),
      );
      assert.match(rest.slice(rest.indexOf(' ORDER BY ') + order(rest).length), /\b2\b/);
      // After a missing value of a descending first path, and in an ascending order, the rows
      // after the place are one range: one statement.
      await items.find({ where, orderBy, after: { values: [undefined, 'b'], key: 'k:9' } });
      await items.find({
        where,
        orderBy: [{ path: 'rank', direction: 'asc' }],
        after: { values: [7], key: 'k:9' },
      });
      assert.equal(sent.splice(0).length, 2);
    });

    test('[record-t78] an index of the name whose field list, order of fields or uniqueness is another is named as changed', async () => {
      const index: StoreIndex = {
        name: 'ix_items_expiry',
        fields: ['expiresAt', 'state', 'meta.n'],
      };
      const { store } = await recorded('drifted');
      const d = store.dialect;
      const detail = target.indexDetail(index, d);
      assert.equal(d.isCurrentIndex(index, detail), true);
      // Three fields in the database, two declared (and the other way round).
      const two: StoreIndex = { ...index, fields: ['expiresAt', 'state'] };
      assert.equal(d.isCurrentIndex(two, detail), false);
      assert.equal(d.isCurrentIndex(index, target.indexDetail(two, d)), false);
      assert.equal(d.isCurrentIndex(two, target.indexDetail(two, d)), true);
      if (target.hasIndexPaths) {
        // As many fields, another path or another order.
        assert.equal(
          d.isCurrentIndex({ ...index, fields: ['expiresAt', 'state', 'meta.m'] }, detail),
          false,
        );
        assert.equal(
          d.isCurrentIndex({ ...index, fields: ['state', 'expiresAt', 'meta.n'] }, detail),
          false,
        );
      }
      if (target.hasUniqueIndexes) {
        const unique: StoreIndex = { name: 'ux_items_code', fields: ['code'], unique: true };
        const plain: StoreIndex = { name: 'ux_items_code', fields: ['code'] };
        assert.equal(d.isCurrentIndex(unique, target.indexDetail(unique, d)), true);
        assert.equal(d.isCurrentIndex(unique, target.indexDetail(plain, d)), false);
        assert.equal(d.isCurrentIndex(plain, target.indexDetail(unique, d)), false);
      }
      // What a start reads of the catalog: the index is there, and named as changed.
      const rows = [
        { kind: 'table', name: 'items', detail: null },
        { kind: 'index', name: index.name, detail },
      ];
      const inspected = (await recorded('inspected', rows)).store.collection('items');
      testMatch.same(await inspected.inspect([index]), {
        hasCollection: true,
        indexes: [index.name],
        changed: [],
      });
      testMatch.same((await inspected.inspect([two]))?.changed, [index.name]);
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
