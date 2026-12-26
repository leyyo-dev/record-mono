import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, StoreRegexLimitError, type StoreWhere } from '@leyyo/record';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { OracleRecordStore } from '@leyyo/record-oracle';
import { SqlDatabaseError, sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { vitestKit } from '@leyyo/test/vitest';
import { sqlJoinedSuite } from '../../../test/sql-joined.ts';
import { sqlPlanSuite } from '../../../test/sql-plan.ts';
import { sqlSetupSuite } from '../../../test/sql-setup.ts';

// Runs against a real server when SQL_ORACLE_HOST is set, with the other SQL_ORACLE_* keys of the
// driver's config (Oracle 21c or later, SQL_ORACLE_DATABASE the service name, a user that may create
// users and tables in them, e.g. SYSTEM); skipped otherwise. Each run creates a schema of its own (a
// user without a password) and drops it at the end.
const env = testTool.envOf('SQL_ORACLE');
const isSet = env['host'] !== undefined;

/** The options of the server, from the SQL_ORACLE_* keys of the driver's config. */
const server = (): SqlServerOptions => ({
  host: env['host'] ?? '',
  port: env['port'] === undefined ? undefined : Number(env['port']),
  database: env['database'] ?? '',
  user: env['user'] ?? '',
  password: env['password'],
});

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const database = SqlOracle.create(`${prefix}-db`).configure(server()).attach();
  await database.connect();
  await database.execute(`CREATE USER "${name}" NO AUTHENTICATION`);
  await database.execute(`ALTER USER "${name}" QUOTA UNLIMITED ON USERS`);
  const store = OracleRecordStore.create(prefix).database(database).schema(name).attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      await database.execute(`DROP USER "${name}" CASCADE`);
      await database.close();
    },
  };
};

describe.skipIf(!isSet)('oracle', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe.skipIf(!isSet)('oracle indexes', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  // The key of a field in the index of record-oracle before record-60: its type and its JSON
  // text, NULL when one of the fields is missing.
  const oldKey = (path: string): string => {
    const type = (p: string): string => `JSON_VALUE("value", '$."${p}".type()')`;
    return (
      `(CASE WHEN (${type('state')} IS NOT NULL) AND (${type('n')} IS NOT NULL) THEN ${type(path)} || ':' || ` +
      `JSON_QUERY("value", '$."${path}"' RETURNING VARCHAR2(1000) WITH ARRAY WRAPPER) END)`
    );
  };
  sqlPlanSuite({
    create,
    // The plan table belongs to the session, so both statements run on one connection.
    explain: (store, sql, params) =>
      store.inTransaction(async (session) => {
        await session.run(`EXPLAIN PLAN FOR ${sql}`, params);
        const plan = await session.run(
          "SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, NULL, 'BASIC'))",
        );
        return plan.rows.map((r) => String(r['PLAN_TABLE_OUTPUT'])).join('\n');
      }),
    analyze: (table) => {
      const [owner = '', name = ''] = table.split('.');
      return [`BEGIN DBMS_STATS.GATHER_TABLE_STATS('${owner}', '${name}'); END;`];
    },
    // `EXPLAIN PLAN` sees no bound value, so Oracle reckons with the average state, and with ten
    // states (a tenth of the table each) it scans the table. So the page is of a hundred records
    // of 20 000, among 500 states. (Run with the value seen and a histogram on the columns of the
    // index, it read the index for the tenth too: 62 buffers for 1256.)
    rows: 20_000,
    pagedState: 'rare',
    states: 500,
    // The window of the page (`WINDOW NOSORT STOPKEY` from the index); the `SORT ORDER BY` above
    // it sorts only the rows of the page.
    sort: /WINDOW SORT/,
    oldIndex: (table, name) => [
      `CREATE INDEX "${name}" ON ${table} (${oldKey('state')}, ${oldKey('n')})`,
    ],
    dropIndex: (_table, name) => [`DROP INDEX "${name}"`],
  });
});

describe.skipIf(!isSet)('what is particular to Oracle', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  test('[entity-t493] an empty string is a string, not NULL; a path never steps into an array', async () => {
    const target = await create(`oracle_${String(process.pid)}_${String(Date.now())}`);
    const col = target.collection;
    try {
      await col.insert('e', { s: '', a: [{ b: 1 }] });
      await col.insert('f', { s: 'x', a: { b: 1 } });
      const keys = async (...where: StoreWhere[]): Promise<string[]> =>
        (await col.find({ where, isConsistent: true })).map((r) => r.key).sort();
      testMatch.same(await keys({ path: 's', op: 'eq', values: [''] }), ['e']);
      testMatch.same(await keys({ path: 's', op: 'null' }), []);
      testMatch.same(await keys({ path: 's', op: 'lt', values: ['x'] }), ['e']);
      testMatch.same(await keys({ path: 's', op: 'in', values: ['', 'y'] }), ['e']);
      testMatch.same(await keys({ path: 'a.b', op: 'eq', values: [1] }), ['f']);
      testMatch.same(await keys({ path: 'a.b', op: 'undefined' }), ['e']);
      testMatch.same(
        (await col.find({ orderBy: [{ path: 's', direction: 'asc' }] })).map((r) => r.key),
        ['e', 'f'],
      );
    } finally {
      await target.dispose?.();
      await col.store.close();
    }
  });
});

describe.skipIf(!isSet)('oracle transactions', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  sqlJoinedSuite(SqlOracle, async (name, acquireTimeoutMs, max = 3) => {
    const database = SqlOracle.create('joined-db')
      .configure({ ...server(), pool: { max, acquireTimeoutMs } })
      .attach();
    await database.connect();
    await database.execute(`CREATE USER "${name}" NO AUTHENTICATION`);
    await database.execute(`ALTER USER "${name}" QUOTA UNLIMITED ON USERS`);
    const store = OracleRecordStore.create('joined').database(database).schema(name).attach();
    await store.connect();
    const collection = store.collection('items');
    await collection.ensureCollection();
    return {
      database,
      collection,
      dispose: async () => {
        await database.execute(`DROP USER "${name}" CASCADE`);
        await database.close();
        recordStores.$testReset();
        sqls.$testReset();
      },
    };
  });
});

sqlSetupSuite({
  role: 'oracle',
  create: (name) => OracleRecordStore.create(name),
  tables: ['"items"', '"docs"."x"'],
  keyOrder: 'd."key" ASC',
  hasKeyInIndex: true,
  hasUniqueIndexes: true,
  // `columns|uniqueness` of `all_ind_columns` and `all_indexes`: three columns per field, and
  // the key at the end of an index that is not unique.
  indexDetail: (index) =>
    index.unique === true
      ? `${String(index.fields.length * 3)}|UNIQUE`
      : `${String(index.fields.length * 3 + 1)}|NONUNIQUE`,
  hasIndexPaths: false,
  resetDatabases: () => {
    sqls.$testReset();
  },
});

describe('the limit of a regular expression (entity-730)', () => {
  afterEach(async () => {
    await testResets.$testRun();
  });

  test('[record-t32] ORA-12733 (an expression too long) is StoreRegexLimitError, other errors stay', () => {
    const database = SqlOracle.create('regex-db')
      .configure({ host: '127.0.0.1', database: 'regex', user: 'u' })
      .attach();
    const store = OracleRecordStore.create('regex').database(database).attach();
    const error = SqlDatabaseError.from(Object.assign(new Error('too long'), { errorNum: 12733 }), {
      database: 'regex-db',
    });
    assert.ok(store.mapError(error, { op: 'list' }) instanceof StoreRegexLimitError);
    const other = SqlDatabaseError.from(Object.assign(new Error('other'), { errorNum: 942 }), {});
    assert.equal(store.mapError(other, { op: 'list' }), other);
  });

  test.skipIf(!isSet)(
    '[record-t33] on a real server the worst accepted expressions run over 200 000 characters and match a text over 4000',
    async () => {
      const target = await create(`regex_${String(process.pid)}_${String(Date.now())}`);
      const col = target.collection;
      try {
        await col.insert('long', { body: 'a'.repeat(200_000) });
        await col.insert('match', { body: `${'a'.repeat(200_000)}b` });
        for (const pattern of [
          '/^a*a?a?a?a?b$/',
          `/a{0,15}${'a'.repeat(60)}b/`,
          '/^[^b]*a{0,7}a?b$/',
        ]) {
          const where: StoreWhere[] = [
            { path: 'body', op: 'matches', values: [pattern], isRegexAllowed: true },
          ];
          testMatch.same(
            (await col.find({ where })).map((r) => r.key),
            ['match'],
            pattern,
          );
        }
      } finally {
        await target.dispose?.();
        await col.store.close();
      }
    },
    120_000,
  );
});
