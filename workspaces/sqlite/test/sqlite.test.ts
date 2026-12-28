import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { container, token } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, StoreExistsError } from '@leyyo/record';
import {
  recordCollectionSuite,
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { SqliteRecordStore } from '@leyyo/record-sqlite';
import { SqlDeadlockError, sqls } from '@leyyo/sql';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { testKit } from '@leyyo/test';
import { sqlPlanSuite } from '../../../test/sql-plan.ts';
import { sqlSetupSuite } from '../../../test/sql-setup.ts';

// SQLite needs no server: every run is a database in memory of its own (or a file of a temp folder).

/** A connected store on a new database in memory, named after the run. */
async function memoryStore(name: string): Promise<SqliteRecordStore> {
  const prefix = name.replaceAll('_', '-');
  const database = SqlSqlite.create(`${prefix}-db`).configure({ file: ':memory:' }).attach();
  const store = SqliteRecordStore.create(prefix).database(database).attach();
  await store.connect();
  return store;
}

const create: RecordStoreSuiteFactory = async (name) => {
  const store = await memoryStore(name);
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: () => sqls.get(`${name.replaceAll('_', '-')}-db`).close(),
    // The one connection runs a transaction alone: nobody else writes meanwhile.
    isSerialized: true,
    // SQLite has no deadlock of its own: the driver's error stands in for the database's.
    abort: async (write) => {
      const database = store.native;
      const stopped = vi
        .spyOn(database, 'execute')
        .mockRejectedValueOnce(
          new SqlDeadlockError({ connection: database.name, driver: database.tech, op: 'execute' }),
        );
      try {
        return await write();
      } finally {
        stopped.mockRestore();
      }
    },
  };
};

describe('sqlite', () => {
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
  recordCollectionSuite(async (name) => ({
    store: await memoryStore(name),
    dispose: () => sqls.get(`${name.replaceAll('_', '-')}-db`).close(),
  }));
});

describe('sqlite indexes', () => {
  sqlPlanSuite({
    create,
    explain: async (store, sql, params) => {
      const plan = await store.native.execute(`EXPLAIN QUERY PLAN ${sql}`, [...params]);
      return plan.rows.map((r) => String(r['detail'])).join('\n');
    },
    analyze: () => ['ANALYZE'],
    sort: /TEMP B-TREE/,
    // The index of record-sqlite before record-60: the JSON text of each path.
    oldIndex: (table, name) => [
      `CREATE INDEX "${name}" ON ${table} (("value" -> '$."state"'), ("value" -> '$."n"'))`,
    ],
    dropIndex: (_table, name) => [`DROP INDEX "${name}"`],
  });
});

sqlSetupSuite({
  role: 'sqlite',
  create: (name) => SqliteRecordStore.create(name),
  tables: ['"items"', '"docs"."x"'],
  keyOrder: 'd."key" ASC',
  hasKeyInIndex: false,
  hasUniqueIndexes: true,
  // `sqlite_master.sql`: the statement that made the index, as it was sent.
  indexDetail: (index, dialect) => dialect.createIndex('"items"', index)[0],
  hasIndexPaths: true,
  resetDatabases: () => {
    sqls.$testReset();
  },
});

describe('a database of its own', () => {
  afterEach(async () => {
    for (const name of ['file-db', 'attached-db', 'patterns-db', 'errors-db', 'tx-db']) {
      await sqls
        .find(name)
        ?.close()
        .catch(() => undefined);
    }
    recordStores.$testReset();
    sqls.$testReset();
  });

  test('[record-t22] the records stay in the file when the database closes and opens again', async () => {
    const folder = testKit.tempFolder();
    try {
      const file = folder.pathOf('records.db');
      const database = SqlSqlite.create('file-db').configure({ file }).attach();
      const store = SqliteRecordStore.create('file').database(database).attach();
      await store.connect();
      const bikes = store.collection('bikes');
      await bikes.ensureCollection();
      await bikes.insert('b1', { model: 'city', gears: 7 });
      await database.close();
      await database.connect();
      testMatch.like(await bikes.get('b1'), { key: 'b1', value: { model: 'city', gears: 7 } });
      await database.close();
    } finally {
      folder.remove();
    }
  });

  test('[record-t23] .schema(...) names an attached database; its tables and indexes live there', async () => {
    const database = SqlSqlite.create('attached-db').configure({ file: ':memory:' }).attach();
    await database.connect();
    await database.execute("ATTACH DATABASE ':memory:' AS docs");
    const store = SqliteRecordStore.create('attached').database(database).schema('docs').attach();
    await store.connect();
    const items = store.collection('items');
    await items.ensureCollection();
    await items.ensureIndex({ name: 'ux_items_code', fields: ['code'], unique: true });
    await items.insert('i1', { code: 'A' });
    const rows = await database.execute<{ name: string }>(
      "SELECT name FROM docs.sqlite_master WHERE tbl_name = 'items' ORDER BY name",
    );
    assert.ok(rows.rows.some((r) => r.name === 'ux_items_code'));
    const error = await testTool.rejectionOf(items.insert('i2', { code: 'A' }));
    assert.ok(error instanceof StoreExistsError);
    testMatch.like(error.params, { index: 'ux_items_code' });
  });

  test('[record-t24] a pattern is case sensitive and reads [ ] as text; an expression runs in the process', async () => {
    const store = await memoryStore('patterns');
    const notes = store.collection('notes');
    await notes.ensureCollection();
    await notes.insert('n1', { text: 'Alpha [x] 50%' });
    await notes.insert('n2', { text: 'alpha_y' });
    await notes.insert('n3', { text: 7 });
    const keys = async (op: 'matches' | 'not-matches', value: string): Promise<string[]> =>
      (await notes.find({ where: [{ path: 'text', op, values: [value] }] }))
        .map((r) => r.key)
        .sort();
    testMatch.same(await keys('matches', 'Alpha*'), ['n1']);
    testMatch.same(await keys('matches', '*[x]*'), ['n1']);
    testMatch.same(await keys('matches', '*50%'), ['n1']);
    testMatch.same(await keys('matches', 'alpha?y'), ['n2']);
    testMatch.same(await keys('matches', '/^[Aa]lpha/'), ['n1', 'n2']);
    // A value of another type matches neither the operator nor its negation.
    testMatch.same(await keys('not-matches', '/^A/'), ['n2']);
  });

  test('[record-t25] a taken key names no index; a taken value of a unique index names it', async () => {
    const store = await memoryStore('errors');
    const users = store.collection('users');
    await users.ensureCollection();
    await users.ensureIndex({ name: 'ux_users_email', fields: ['email'], unique: true });
    await users.insert('u1', { email: 'a@x.test' });
    const key = await testTool.rejectionOf(users.insert('u1', { email: 'b@x.test' }));
    assert.ok(key instanceof StoreExistsError);
    assert.ok(!('index' in key.params));
    testMatch.like(key.params, { connection: 'errors', driver: 'sqlite' });
    const value = await testTool.rejectionOf(users.insert('u2', { email: 'a@x.test' }));
    assert.ok(value instanceof StoreExistsError);
    testMatch.like(value.params, { index: 'ux_users_email' });
    // 1 and "1" are two values of the index.
    await users.insert('u3', { email: 1 });
    await users.insert('u4', { email: '1' });
  });

  test('[record-t26] a transaction holds the database: the others wait, a throw keeps nothing', async () => {
    const store = await memoryStore('tx');
    const items = store.collection('items');
    await items.ensureCollection();
    const order: string[] = [];
    const writing = Promise.withResolvers<undefined>();
    const inside = store.transaction(async (tx) => {
      await tx.insert(items, 'a', { n: 1 });
      writing.resolve(undefined);
      await testTool.settle();
      order.push('tx');
    });
    // Once the transaction wrote; a write that starts beside it may run before it begins.
    await writing.promise;
    const outside = items.insert('b', { n: 2 }).then(() => order.push('outside'));
    await Promise.all([inside, outside]);
    testMatch.same(order, ['tx', 'outside']);
    const own = new TypeError('own');
    const error = await testTool.rejectionOf(
      store.transaction(async (tx) => {
        await tx.insert(items, 'c', { n: 3 });
        throw own;
      }),
    );
    assert.equal(error, own);
    assert.equal(await items.get('c'), undefined);
  });

  test('[record-t128] with one connection, counters and collections that join no transaction stay in the open one', async () => {
    const store = await memoryStore('one');
    const items = store.collection('items');
    await items.ensureCollection();
    const undo = new TypeError('undo');
    const error = await testTool.rejectionOf(
      store.native.transaction(async () => {
        assert.equal(await items.increment('ids'), 1);
        await store.outsideTransaction(() => items.insert('a', { n: 1 }));
        await store.collection('made').ensureCollection();
        throw undo;
      }),
    );
    assert.equal(error, undo);
    assert.equal(await items.get('a'), undefined);
    assert.equal(await items.increment('ids'), 1);
  });

  test('[record-t148] a store that is not connected finds the transaction of its database by name, token or itself, and none before that is there', async () => {
    const setup = SqliteRecordStore.create('by-name').database('lazy-db').attach();
    // Nothing of the name yet: no error, and nothing opened.
    assert.equal(setup.isInTransaction, false);
    const database = SqlSqlite.create('lazy-db').configure({ file: ':memory:' }).attach();
    const key = token<SqlSqlite>('test.record.LazyDatabase');
    const byToken = SqliteRecordStore.create('by-token').database(key).attach();
    assert.equal(byToken.isInTransaction, false);
    container.provide(key, { useValue: database });
    const itself = SqliteRecordStore.create('itself').database(database).attach();
    const stores = [setup, byToken, itself];
    testMatch.same(
      stores.map((s) => s.isInTransaction),
      [false, false, false],
    );
    assert.equal(database.isConnected, false);
    await database.connect();
    await database.transaction(() => {
      testMatch.same(
        stores.map((s) => s.isInTransaction),
        [true, true, true],
      );
      return Promise.resolve();
    });
    await database.close();
  });

  test('[record-t27] claims fall back to the CAS loop; expiry and the clock run in SQLite', () => {
    const store = SqliteRecordStore.create('caps').attach();
    assert.equal(store.tech, 'sqlite');
    testMatch.same(store.capabilities, { hasUniqueIndexes: true, hasTransactions: true });
    testMatch.same(store.recordCapabilities, {
      claimDue: 'fallback',
      expire: 'native',
      clock: 'native',
    });
  });
});
