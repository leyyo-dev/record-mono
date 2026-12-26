import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import {
  recordStores,
  StoreExistsError,
  StoreMissingError,
  StoreRegexLimitError,
} from '@leyyo/record';
import { SqlStoreCollection } from '@leyyo/record-sql';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { SqlDatabaseError, sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { vitestKit } from '@leyyo/test/vitest';
import { sqlJoinedSuite } from '../../../test/sql-joined.ts';
import { sqlPlanSuite } from '../../../test/sql-plan.ts';
import { sqlRaceSuite } from '../../../test/sql-race.ts';
import { sqlSetupSuite } from '../../../test/sql-setup.ts';

// Runs against a real server when SQL_MYSQL_HOST is set, with the other SQL_MYSQL_* keys of the
// driver's config (a user that may create databases, e.g. root); skipped otherwise. Each run creates
// a database of its own and drops it at the end.
const env = testTool.envOf('SQL_MYSQL');
const isSet = env['host'] !== undefined;

/** The options of the server, from the SQL_MYSQL_* keys of the driver's config. */
const server = (): SqlServerOptions => ({
  host: env['host'] ?? '',
  port: env['port'] === undefined ? undefined : Number(env['port']),
  database: env['database'] ?? '',
  user: env['user'] ?? '',
  password: env['password'],
});

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const database = SqlMysql.create(`${prefix}-db`).configure(server()).attach();
  await database.connect();
  await database.execute(`CREATE SCHEMA ${name}`);
  const store = MysqlRecordStore.create(prefix).database(database).schema(name).attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    // A read in a transaction is SELECT ... FOR UPDATE: two that cross deadlock.
    isLocking: true,
    dispose: async () => {
      await database.execute(`DROP DATABASE IF EXISTS ${name}`);
      await database.close();
    },
  };
};

describe.skipIf(!isSet)('mysql', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe.skipIf(!isSet)('mysql tables with a padded key', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });

  test('[record-t109] a table made with the older collation of the key reads and removes the very key too, and takes both keys after the change of the README', async () => {
    const { collection, dispose } = await create(`padded_${String(Date.now())}`);
    try {
      assert.ok(collection instanceof SqlStoreCollection);
      assert.ok(collection.store instanceof MysqlRecordStore);
      const { table } = collection;
      const database = collection.store.native;
      const collate = (name: string): Promise<unknown> =>
        database.execute(
          `ALTER TABLE ${table} MODIFY \`key\` VARCHAR(250) CHARACTER SET utf8mb4 COLLATE ${name} NOT NULL`,
        );
      await collate('utf8mb4_bin');
      await collection.insert('ali', { n: 1 });
      assert.equal(await collection.get('ali '), undefined);
      await assert.rejects(collection.remove('ali '), StoreMissingError);
      await assert.rejects(collection.replace('ali ', { n: 2 }), StoreMissingError);
      await assert.rejects(collection.upsert('ali ', { n: 2 }), StoreExistsError);
      await collate('utf8mb4_0900_bin');
      await collection.upsert('ali ', { n: 2 });
      assert.deepEqual((await collection.get('ali'))?.value, { n: 1 });
      assert.deepEqual((await collection.get('ali '))?.value, { n: 2 });
    } finally {
      await dispose?.();
      recordStores.$testReset();
      sqls.$testReset();
    }
  });
});

describe.skipIf(!isSet)('mysql indexes', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  // The key of a field in the index of record-mysql before record-60: its type and its text.
  const oldKey = (path: string): string => {
    const x = `JSON_EXTRACT(\`value\`, '$."${path}"')`;
    return `(CAST(CONCAT(JSON_TYPE(${x}), ':', JSON_UNQUOTE(${x})) AS CHAR(255)) COLLATE utf8mb4_bin)`;
  };
  sqlPlanSuite({
    create,
    explain: async (store, sql, params) => {
      const plan = await store.native.execute(`EXPLAIN FORMAT=TREE ${sql}`, [...params]);
      return plan.rows.map((r) => String(r['EXPLAIN'])).join('\n');
    },
    analyze: (table) => [`ANALYZE TABLE ${table}`],
    sort: /Sort/,
    oldIndex: (table, name) => [
      `CREATE INDEX \`${name}\` ON ${table} (${oldKey('state')}, ${oldKey('n')})`,
    ],
    dropIndex: (table, name) => [`DROP INDEX \`${name}\` ON ${table}`],
  });
});

describe.skipIf(!isSet)('mysql races', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  sqlRaceSuite({
    open: async (name, count) => {
      const databases = Array.from({ length: count }, (_v, i) =>
        SqlMysql.create(`race-${String(i)}-db`)
          .configure(server())
          .attach(),
      );
      await Promise.all(databases.map((d) => d.connect()));
      await databases[0]?.execute(`CREATE SCHEMA ${name}`);
      const stores = databases.map((d, i) =>
        MysqlRecordStore.create(`race-${String(i)}`)
          .database(d)
          .schema(name)
          .attach(),
      );
      await Promise.all(stores.map((s) => s.connect()));
      return {
        stores,
        dispose: async () => {
          await databases[0]?.execute(`DROP DATABASE IF EXISTS ${name}`);
          await Promise.all(databases.map((d) => d.close()));
          recordStores.$testReset();
          sqls.$testReset();
        },
      };
    },
  });
});

describe.skipIf(!isSet)('mysql transactions', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  sqlJoinedSuite(SqlMysql, async (name, acquireTimeoutMs, max = 3) => {
    const database = SqlMysql.create('joined-db')
      .configure({ ...server(), pool: { max, acquireTimeoutMs } })
      .attach();
    await database.connect();
    await database.execute(`CREATE SCHEMA ${name}`);
    const store = MysqlRecordStore.create('joined').database(database).schema(name).attach();
    await store.connect();
    const collection = store.collection('items');
    await collection.ensureCollection();
    return {
      database,
      collection,
      dispose: async () => {
        await database.execute(`DROP DATABASE IF EXISTS ${name}`);
        await database.close();
        recordStores.$testReset();
        sqls.$testReset();
      },
    };
  });
});

sqlSetupSuite({
  role: 'mysql',
  create: (name) => MysqlRecordStore.create(name),
  tables: ['`items`', '`docs`.`x`'],
  keyOrder: 'd.`key` ASC',
  hasKeyInIndex: false,
  hasUniqueIndexes: true,
  // `parts|non-unique|guarded|paths` of `information_schema.STATISTICS`, as MySQL 8.4 answers it.
  indexDetail: (index) =>
    [
      index.fields.length * 3,
      index.unique === true ? 0 : 1,
      0,
      index.fields
        .flatMap((f) => {
          const path = f
            .split('.')
            .map((s) => `"${s}"`)
            .join('.');
          return [path, path, path];
        })
        .join(','),
    ].join('|'),
  hasIndexPaths: true,
  // ER_OUT_OF_SORTMEMORY, as mysql2 throws it.
  sortOverflow: () =>
    Object.assign(new Error('Out of sort memory, consider increasing server sort buffer size'), {
      code: 'ER_OUT_OF_SORTMEMORY',
      errno: 1038,
    }),
  resetDatabases: () => {
    sqls.$testReset();
  },
});

describe('the limit of a regular expression (entity-730)', () => {
  afterEach(async () => {
    await testResets.$testRun();
  });

  test("[record-t13] MySQL's regexp time and stack limits are StoreRegexLimitError, other errors stay", () => {
    const database = SqlMysql.create('regex-db')
      .configure({ host: '127.0.0.1', database: 'regex', user: 'u' })
      .attach();
    const store = MysqlRecordStore.create('regex').database(database).attach();
    for (const native of [{ code: 'ER_REGEXP_TIME_OUT', errno: 3699 }, { errno: 3698 }]) {
      const error = SqlDatabaseError.from(Object.assign(new Error('regexp'), native), {
        database: 'regex-db',
      });
      assert.ok(store.mapError(error, { op: 'list' }) instanceof StoreRegexLimitError);
    }
    const other = SqlDatabaseError.from(Object.assign(new Error('other'), { errno: 1064 }), {});
    assert.equal(store.mapError(other, { op: 'list' }), other);
  });

  test.skipIf(!isSet)(
    '[record-t14] a match past regexp_time_limit on a real server is StoreRegexLimitError',
    async () => {
      const database = SqlMysql.create('regex-real-db').configure(server()).attach();
      await database.connect();
      const store = MysqlRecordStore.create('regex-real').database(database).attach();
      const e = await database
        .execute(`SELECT REPEAT('a', 200000) REGEXP '^a*a?a?a?a?b$' AS m`)
        .then(
          () => undefined,
          (failure: unknown) => failure,
        );
      assert.ok(store.mapError(e, { op: 'list' }) instanceof StoreRegexLimitError, String(e));
    },
  );
});
