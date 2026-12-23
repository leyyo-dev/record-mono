// The index tests every SQL record store runs on its database: the plans of the statements the
// store writes, and what it says of an index made with an older definition.
import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  storeMatcher,
  type StoreCollection,
  type StoreIndex,
  type StoreOrder,
  type StoreQuery,
  type StoreRecord,
} from '@leyyo/record';
import type { RecordStoreSuiteFactory, RecordStoreSuiteTarget } from '@leyyo/record-testing';
import { SqlRecordStore, SqlStoreCollection } from '@leyyo/record-sql';

// Filling the table of a run on an emulated server takes long.
const PLAN_MS = 300_000;
// Enough records for most planners to prefer an index over a scan of the table.
const ROWS = 4_000;
// Every tenth record has the common state, one in 200 the rare one.
const COMMON_EVERY = 10;
const RARE_EVERY = 200;
// Makes a record as wide as a real one, so the table has many pages.
const PAD = 'p'.repeat(200);

// A value as big as a chunk of an upload: a mebibyte, which no sort buffer of a default setup holds.
const BIG = 'b'.repeat(1024 * 1024);
// How many records have it, and how many small ones stand beside them.
const BIG_ROWS = 40;
// Of this many order values, so several records share each and the key decides among them.
const BIG_TIES = 10;

/** Whether a store is a SQL record store, of any driver. */
const isSqlStore = (store: unknown): store is SqlRecordStore => store instanceof SqlRecordStore;

/** A statement the store sent, with its parameters. */
interface SentStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** What the suite needs of a driver. */
export interface SqlPlanTarget {
  /** Opens the store and gives an empty collection, as for the shared suites. */
  readonly create: RecordStoreSuiteFactory;
  /** The plan the database makes for a statement of the store, as text that names its indexes. */
  readonly explain: (
    store: SqlRecordStore,
    sql: string,
    params: readonly unknown[],
  ) => Promise<string>;
  /** The statements that refresh the statistics of the table (its qualified, quoted name). */
  readonly analyze: (table: string) => readonly string[];
  /**
   * How many records the table gets, when the planner of the database needs more than 4 000 to
   * prefer the index (SQL Server scans and sorts a table of a few hundred pages on purpose).
   */
  readonly rows?: number;
  /**
   * The state of the paged statement, when the planner of the database takes the index in its
   * plan only for a rarer value than the common one (a tenth of the records).
   */
  readonly pagedState?: string;
  /**
   * How many other states the records have (10 when not given), when the planner estimates an
   * equality with a bound value by the number of distinct values: Oracle, which sees no value of
   * a bind in `EXPLAIN PLAN`.
   */
  readonly states?: number;
  /** What the plan says when it sorts for an `ORDER BY`. */
  readonly sort: RegExp;
  /**
   * The statements that make the index of the fields `state` and `n` as the store made it before
   * the keys of a path had one writer (record-60), under the same name.
   */
  readonly oldIndex: (table: string, name: string) => readonly string[];
  /** The statements that drop an index (and what it made beside itself). */
  readonly dropIndex: (table: string, name: string) => readonly string[];
}

/** The index tests of a SQL record store on its database. */
export function sqlPlanSuite(target: SqlPlanTarget): void {
  let made: RecordStoreSuiteTarget | undefined;
  let collection: SqlStoreCollection;
  let store: SqlRecordStore;
  const index: StoreIndex = { name: 'ix_plan_state_n', fields: ['state', 'n'] };
  const rows = target.rows ?? ROWS;
  const pagedState = target.pagedState ?? 'x';
  const states = target.states ?? COMMON_EVERY;

  /** The statement a call of the collection sends, taken on its way to the database. */
  const sent = async (call: (c: StoreCollection) => Promise<unknown>): Promise<SentStatement> => {
    const database = store.native;
    const execute = database.execute.bind(database);
    const statements: SentStatement[] = [];
    database.execute = (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return execute(sql, params);
    };
    try {
      await call(collection);
    } finally {
      database.execute = execute;
    }
    const [statement] = statements;
    assert.ok(statement !== undefined);
    return statement;
  };

  const run = async (statements: readonly string[]): Promise<void> => {
    for (const statement of statements) {
      await store.session().run(statement);
    }
  };

  beforeAll(async () => {
    made = await target.create(`plan_${String(process.pid)}_${String(Date.now())}`);
    assert.ok(made.collection instanceof SqlStoreCollection);
    collection = made.collection;
    const owner = collection.store;
    assert.ok(isSqlStore(owner));
    store = owner;
    // One transaction, so the rows cost no commit each.
    await store.inTransaction(async (session) => {
      for (let i = 1; i <= rows; i++) {
        const state =
          i % RARE_EVERY === 0 ? 'rare' : i % COMMON_EVERY === 0 ? 'x' : `s${String(i % states)}`;
        await collection.insertIn(session, `k${String(i).padStart(6, '0')}`, {
          state,
          n: (i * 7919) % 1000,
          pad: PAD,
        });
      }
    });
  }, PLAN_MS);

  afterAll(async () => {
    if (made === undefined) {
      return;
    }
    await made.dispose?.();
    await store.close();
  }, PLAN_MS);

  describe('the indexes of a collection on its database', () => {
    test(
      '[record-t71] an index made with an older definition is named as changed, never dropped; made again it is current',
      async () => {
        await run(target.oldIndex(collection.table, index.name));
        const old = await collection.inspect([index]);
        assert.ok(old !== undefined);
        assert.ok(old.indexes.map((i) => i.toLowerCase()).includes(index.name));
        assert.deepEqual(old.changed, [index.name]);
        // The index command makes nothing over an index of the name, and drops nothing.
        await collection.ensureIndex(index);
        assert.deepEqual((await collection.inspect([index]))?.changed, [index.name]);
        // Dropped (by a migration) and made again, it is the current one.
        await run(target.dropIndex(collection.table, index.name));
        assert.ok(!(await collection.inspect([index]))?.indexes.includes(index.name));
        await collection.ensureIndex(index);
        const current = await collection.inspect([index]);
        assert.ok(current !== undefined);
        assert.ok(current.indexes.map((i) => i.toLowerCase()).includes(index.name));
        assert.deepEqual(current.changed, []);
        // An index of the name with another field list (three fields made, two declared: what a
        // changed declaration leaves in a database) is named as changed too. On a table of its
        // own: a further index on the table of the plans changes what some planners choose.
        const other = await target.create(`drift_${String(process.pid)}_${String(Date.now())}`);
        try {
          assert.ok(other.collection instanceof SqlStoreCollection);
          const drifted = other.collection;
          const first: StoreIndex = { name: 'ix_plan_expiry', fields: ['expiresAt', 'state', 'n'] };
          const declared: StoreIndex = { ...first, fields: ['expiresAt', 'state'] };
          await drifted.ensureIndex(first);
          assert.deepEqual((await drifted.inspect([first]))?.changed, []);
          assert.deepEqual((await drifted.inspect([declared]))?.changed, [first.name]);
          // Nothing is made over it, and nothing dropped.
          await drifted.ensureIndex(declared);
          assert.deepEqual((await drifted.inspect([declared]))?.changed, [first.name]);
          assert.deepEqual((await drifted.inspect([first]))?.changed, []);
        } finally {
          await other.dispose?.();
          await other.collection.store.close();
        }
      },
      PLAN_MS,
    );

    test(
      '[record-t70] the database reads a declared index for an equality, and for an equality with an order and a window without a sort',
      async () => {
        await collection.ensureIndex(index);
        await run(target.analyze(collection.table));
        const named = (plan: string): boolean => plan.toLowerCase().includes(index.name);
        // A page of one state in the order of the second field: the index gives the rows
        // in order (with the key at its end), so nothing is sorted.
        const paged = await sent((c) =>
          c.find({
            where: [{ path: 'state', op: 'eq', values: [pagedState] }],
            orderBy: [{ path: 'n', direction: 'asc' }],
            limit: 20,
            offset: 40,
          }),
        );
        const pagedPlan = await target.explain(store, paged.sql, paged.params);
        assert.ok(named(pagedPlan), pagedPlan);
        assert.doesNotMatch(pagedPlan, target.sort);
        // The rows it gives are the ones the order names.
        const page = await collection.find({
          where: [{ path: 'state', op: 'eq', values: [pagedState] }],
          orderBy: [{ path: 'n', direction: 'asc' }],
          limit: 20,
          offset: 40,
        });
        assert.equal(page.length, 20);
        const order = page.map((r) => [Number(r.value['n']), r.key] as const);
        assert.deepEqual(
          order,
          [...order].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)),
        );
        // An equality alone, of a rare value.
        const equal = await sent((c) =>
          c.find({ where: [{ path: 'state', op: 'eq', values: ['rare'] }] }),
        );
        const equalPlan = await target.explain(store, equal.sql, equal.params);
        assert.ok(named(equalPlan), equalPlan);
        assert.equal(
          (await collection.find({ where: [{ path: 'state', op: 'eq', values: ['rare'] }] }))
            .length,
          rows / RARE_EVERY,
        );
      },
      PLAN_MS,
    );

    test(
      '[record-t77] a page by after reads the declared index from its place on, without a sort, and gives the records an offset gives',
      async () => {
        await collection.ensureIndex(index);
        await run(target.analyze(collection.table));
        const where = [{ path: 'state', op: 'eq', values: [pagedState] }] as const;
        const orderBy = [{ path: 'n', direction: 'asc' }] as const;
        const before = await collection.find({ where, orderBy, limit: 40 });
        const last = before.at(-1);
        assert.ok(last !== undefined);
        const after = storeMatcher.position(last, orderBy);
        const paged = await sent((c) => c.find({ where, orderBy, limit: 20, after }));
        const plan = await target.explain(store, paged.sql, paged.params);
        assert.ok(plan.toLowerCase().includes(index.name), plan);
        assert.doesNotMatch(plan, target.sort);
        assert.deepEqual(
          (await collection.find({ where, orderBy, limit: 20, after })).map((r) => r.key),
          (await collection.find({ where, orderBy, limit: 20, offset: 40 })).map((r) => r.key),
        );
      },
      PLAN_MS,
    );
  });

  describe('ordered reads of records with big values', () => {
    let big: RecordStoreSuiteTarget | undefined;
    let records: StoreCollection;
    const at = (i: number): number => (i * 7) % BIG_TIES;
    const keyOf = (i: number): string => `big-${String(i).padStart(3, '0')}`;
    /** The keys of the big records in an order of `at` (or `n`), then the key ascending. */
    const expected = (direction: 'asc' | 'desc'): string[] =>
      Array.from({ length: BIG_ROWS }, (_v, i) => i)
        .sort((a, b) => (direction === 'asc' ? at(a) - at(b) : at(b) - at(a)) || a - b)
        .map(keyOf);
    const keys = (found: readonly StoreRecord[]): string[] => found.map((r) => r.key);
    // `group` and `at` are in the declared index; `other` and `n` hold the same values without one.
    const indexed = (direction: 'asc' | 'desc'): Pick<StoreQuery, 'where' | 'orderBy'> => ({
      where: [{ path: 'group', op: 'eq', values: ['big'] }],
      orderBy: [{ path: 'at', direction }],
    });
    const bare = (direction: 'asc' | 'desc'): Pick<StoreQuery, 'where' | 'orderBy'> => ({
      where: [{ path: 'other', op: 'eq', values: ['big'] }],
      orderBy: [{ path: 'n', direction }],
    });
    /** Every page of `size` by `after`, until one comes short. */
    const pagesOf = async (
      query: Pick<StoreQuery, 'where' | 'orderBy' | 'select'>,
      size: number,
    ): Promise<StoreRecord[]> => {
      const orderBy: readonly StoreOrder[] = query.orderBy ?? [];
      const found: StoreRecord[] = [];
      for (;;) {
        const last = found.at(-1);
        const page = await records.find({
          ...query,
          limit: size,
          ...(last === undefined ? {} : { after: storeMatcher.position(last, orderBy) }),
        });
        found.push(...page);
        if (page.length < size) {
          return found;
        }
      }
    };
    /**
     * The whole read, a window and the pages by `after` of a query, in both directions; how many
     * records the whole reads gave.
     */
    const reads = async (
      query: (direction: 'asc' | 'desc') => Pick<StoreQuery, 'where' | 'orderBy'>,
    ): Promise<number> => {
      let read = 0;
      for (const direction of ['asc', 'desc'] as const) {
        const order = expected(direction);
        const whole = await records.find(query(direction));
        assert.deepEqual(keys(whole), order);
        // The values come whole.
        assert.ok(whole.every((r) => String(r.value['bytes']).length === BIG.length));
        assert.deepEqual(
          keys(await records.find({ ...query(direction), limit: 7, offset: 5 })),
          order.slice(5, 12),
        );
        assert.deepEqual(keys(await records.find({ ...query(direction), limit: 3 })), [
          ...order.slice(0, 3),
        ]);
        assert.deepEqual(keys(await pagesOf(query(direction), 9)), order);
        read += whole.length;
      }
      return read;
    };

    beforeAll(async () => {
      big = await target.create(`big_${String(process.pid)}_${String(Date.now())}`);
      records = big.collection;
      await records.ensureIndex({ name: 'ix_big_group_at', fields: ['group', 'at'] });
      // No statistics are gathered: a table as a service leaves it.
      for (let i = 0; i < BIG_ROWS; i++) {
        await records.insert(keyOf(i), {
          group: 'big',
          other: 'big',
          at: at(i),
          n: at(i),
          dueAt: at(i),
          bytes: BIG,
        });
        await records.insert(`small-${String(i).padStart(3, '0')}`, {
          group: 'small',
          other: 'small',
          at: at(i),
          n: at(i),
        });
      }
    }, PLAN_MS);

    afterAll(async () => {
      if (big === undefined) {
        return;
      }
      await big.dispose?.();
      await big.collection.store.close();
    }, PLAN_MS);

    test(
      '[record-t79] records of a mebibyte each are read in the order of a declared index: ascending and descending, whole, by a window and by after',
      async () => {
        assert.equal(await reads(indexed), 2 * BIG_ROWS);
      },
      PLAN_MS,
    );

    test(
      '[record-t80] records of a mebibyte each are read in an order no index has: ascending and descending, whole, by a window and by after',
      async () => {
        assert.equal(await reads(bare), 2 * BIG_ROWS);
      },
      PLAN_MS,
    );

    test(
      '[record-t81] an ordered read that selects the small fields of records of a mebibyte gives them in the order, with an index and without',
      async () => {
        for (const query of [indexed, bare]) {
          for (const direction of ['asc', 'desc'] as const) {
            const select = ['at', 'n'];
            const found = await records.find({ ...query(direction), select });
            assert.deepEqual(keys(found), expected(direction));
            assert.ok(found.every((r) => r.value['bytes'] === undefined));
            assert.deepEqual(
              keys(await pagesOf({ ...query(direction), select }, 9)),
              expected(direction),
            );
          }
        }
      },
      PLAN_MS,
    );

    test(
      '[record-t82] a claim of records of a mebibyte each takes the earliest due first',
      async () => {
        const claimed = await records.claimDue({
          paths: { due: 'dueAt', token: 'claimToken', until: 'claimUntil' },
          now: 1_000,
          token: 'claimer',
          until: 2_000,
          limit: 6,
        });
        assert.deepEqual(keys(claimed), expected('asc').slice(0, 6));
        assert.ok(claimed.every((r) => r.value['claimToken'] === 'claimer'));
        assert.ok(claimed.every((r) => String(r.value['bytes']).length === BIG.length));
      },
      PLAN_MS,
    );
  });
}
