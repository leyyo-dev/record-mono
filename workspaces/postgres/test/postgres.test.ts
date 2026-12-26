import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, StoreExistsError } from '@leyyo/record';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import {
  SqlDatabaseError,
  SqlDuplicateError,
  SqlIntegrityError,
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';
import { sqlJoinedSuite } from '../../../test/sql-joined.ts';
import { sqlPlanSuite } from '../../../test/sql-plan.ts';
import { sqlRaceSuite } from '../../../test/sql-race.ts';
import { sqlSetupSuite } from '../../../test/sql-setup.ts';

// Runs against a real server when SQL_POSTGRES_HOST is set, with the other SQL_POSTGRES_* keys of the
// driver's config; skipped otherwise. Each run creates a schema of its own and drops it at the end.
const env = testTool.envOf('SQL_POSTGRES');
const isSet = env['host'] !== undefined;

/** The options of the server, from the SQL_POSTGRES_* keys of the driver's config. */
const server = (): SqlServerOptions => ({
  host: env['host'] ?? '',
  port: env['port'] === undefined ? undefined : Number(env['port']),
  database: env['database'] ?? '',
  user: env['user'] ?? '',
  password: env['password'],
});

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const database = SqlPostgres.create(`${prefix}-db`).configure(server()).attach();
  await database.connect();
  await database.execute(`CREATE SCHEMA ${name}`);
  const store = PostgresRecordStore.create(prefix).database(database).schema(name).attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    // A read in a transaction is SELECT ... FOR UPDATE: two that cross deadlock.
    isLocking: true,
    dispose: async () => {
      await database.execute(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
      await database.close();
    },
  };
};

describe.skipIf(!isSet)('postgres', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe.skipIf(!isSet)('postgres indexes', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  sqlPlanSuite({
    create,
    explain: async (store, sql, params) => {
      const plan = await store.native.execute(`EXPLAIN ${sql}`, [...params]);
      return plan.rows.map((r) => String(r['QUERY PLAN'])).join('\n');
    },
    analyze: (table) => [`ANALYZE ${table}`],
    sort: /Sort/,
    isWholeSorted: true,
    // The place is a bound of the index scan, not a filter of its rows.
    bound: /Index Scan Backward using [^\n]+\n\s+Index Cond: [^\n]+<= /,
    // The index of record-postgres before record-60: no NULLS FIRST, no key at its end.
    oldIndex: (table, name) => [
      `CREATE INDEX "${name}" ON ${table} (((value #> '{state}')), ((value #> '{n}')))`,
    ],
    dropIndex: (table, name) => [`DROP INDEX ${table.replace(/"[^"]+"$/, `"${name}"`)}`],
  });
});

describe.skipIf(!isSet)('the schema of the store', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  test('[record-t11] a collection creates the schema of .schema(...) when it is missing', async () => {
    const name = `fleet_${String(Date.now())}`;
    const database = SqlPostgres.create('fleet-db').configure(server()).attach();
    await database.connect();
    try {
      const store = PostgresRecordStore.create('fleet').database(database).schema(name).attach();
      await store.connect();
      const collection = store.collection('bikes');
      await collection.ensureCollection();
      await collection.insert('b1', { model: 'city' });
      testMatch.like(await collection.get('b1'), { key: 'b1', value: { model: 'city' } });
    } finally {
      await database.execute(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
      await database.close();
      recordStores.$testReset();
      sqls.$testReset();
    }
  });
});

describe.skipIf(!isSet)('postgres races', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  sqlRaceSuite({
    open: async (name, count) => {
      const databases = Array.from({ length: count }, (_v, i) =>
        SqlPostgres.create(`race-${String(i)}-db`)
          .configure(server())
          .attach(),
      );
      await Promise.all(databases.map((d) => d.connect()));
      const stores = databases.map((d, i) =>
        PostgresRecordStore.create(`race-${String(i)}`)
          .database(d)
          .schema(name)
          .attach(),
      );
      await Promise.all(stores.map((s) => s.connect()));
      return {
        stores,
        dispose: async () => {
          await databases[0]?.execute(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
          await Promise.all(databases.map((d) => d.close()));
          recordStores.$testReset();
          sqls.$testReset();
        },
      };
    },
  });
});

describe.skipIf(!isSet)('postgres transactions', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  sqlJoinedSuite(SqlPostgres, async (name, acquireTimeoutMs, max = 3) => {
    const database = SqlPostgres.create('joined-db')
      .configure({ ...server(), pool: { max, acquireTimeoutMs } })
      .attach();
    await database.connect();
    await database.execute(`CREATE SCHEMA ${name}`);
    const store = PostgresRecordStore.create('joined').database(database).schema(name).attach();
    await store.connect();
    const collection = store.collection('items');
    await collection.ensureCollection();
    return {
      database,
      collection,
      dispose: async () => {
        await database.execute(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
        await database.close();
        recordStores.$testReset();
        sqls.$testReset();
      },
    };
  });
});

sqlSetupSuite({
  role: 'postgres',
  create: (name) => PostgresRecordStore.create(name),
  tables: ['"items"', '"docs"."x"'],
  keyOrder: 'd."key" ASC',
  hasKeyInIndex: true,
  hasUniqueIndexes: true,
  // `pg_get_indexdef` of an index of paths, as PostgreSQL 16 writes it.
  indexDetail: (index) =>
    `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX ${index.name} ON public.items USING btree (` +
    [
      ...index.fields.map((f) => `((value #> '{${f.split('.').join(',')}}'::text[])) NULLS FIRST`),
      ...(index.unique === true ? [] : ['key']),
    ].join(', ') +
    ')',
  hasIndexPaths: true,
  createRaces: [
    ...['42P07', '42710', '42P06'].map(
      (code) => () => SqlDatabaseError.from(Object.assign(new Error('taken'), { code }), {}),
    ),
    () =>
      SqlDuplicateError.from(
        Object.assign(new Error('duplicate key value'), {
          code: '23505',
          schema: 'pg_catalog',
          constraint: 'pg_type_typname_nsp_index',
        }),
        { constraint: 'pg_type_typname_nsp_index' },
      ),
  ],
  resetDatabases: () => {
    sqls.$testReset();
  },
});

describe('error mapping', () => {
  afterEach(() => {
    recordStores.$testReset();
    sqls.$testReset();
  });

  test('[entity-t494] only a duplicate is StoreExistsError; a failed integrity rule passes through as it is', () => {
    const store = PostgresRecordStore.create('mapped').attach();
    const params = { collection: 'items', key: 'a' };
    const taken = store.mapError(
      new SqlDuplicateError({ connection: 'db', op: 'execute', constraint: 'ux_items_email' }),
      params,
    );
    assert.ok(taken instanceof StoreExistsError);
    testMatch.like(taken.params, {
      connection: 'mapped',
      driver: 'postgres',
      index: 'ux_items_email',
    });
    // The primary key names no index.
    const key = store.mapError(
      new SqlDuplicateError({ connection: 'db', op: 'execute', constraint: 'items_pkey' }),
      params,
    );
    assert.ok(key instanceof StoreExistsError);
    assert.ok(!('index' in key.params));
    // A foreign key, check or not-null failure is no clash with another record.
    const integrity = new SqlIntegrityError({
      database: 'db',
      op: 'execute',
      constraint: 'fk_items_owner',
    });
    assert.equal(store.mapError(integrity, params), integrity);
  });
});

describe.skipIf(!isSet)('transactions on a server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  afterEach(async () => {
    await sqls.get('tx-db').close();
    recordStores.$testReset();
    sqls.$testReset();
  });

  const open = async (): Promise<PostgresRecordStore> => {
    const database = SqlPostgres.create('tx-db').configure(server()).attach();
    await database.connect();
    const store = PostgresRecordStore.create('tx').database(database).attach();
    await store.connect();
    return store;
  };

  test('[entity-t495] a COMMIT that the server answers with ROLLBACK is an error, never a success', async () => {
    const store = await open();
    const error = await testTool.rejectionOf(
      store.inTransaction(async (session) => {
        // The failed statement aborts the transaction; the work catches it and goes on.
        await session.run('SELECT 1 / 0').catch(() => undefined);
        return 'done';
      }),
    );
    assert.ok(error instanceof SqlDatabaseError);
  });

  test('[entity-t496] the errors of the work come out as they were thrown; those of the database mapped', async () => {
    const store = await open();
    const own = new TypeError('own');
    await assert.rejects(
      store.transact({ op: 'test' }, () => Promise.reject(own)),
      (e: unknown) => {
        assert.equal(e, own);
        return true;
      },
    );
    await assert.rejects(
      store.transact({ op: 'test' }, (session) => session.run('SELECT * FROM no_such_table')),
      (e: unknown) => !(e instanceof TypeError),
    );
  });
});
