import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { StoreRegexLimitError } from '@leyyo/record';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { SqlDatabaseError, sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { vitestKit } from '@leyyo/test/vitest';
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

sqlSetupSuite({
  role: 'mysql',
  create: (name) => MysqlRecordStore.create(name),
  tables: ['`items`', '`docs`.`x`'],
  keyOrder: 'd.`key` ASC',
  hasUniqueIndexes: true,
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
