import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';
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
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

sqlSetupSuite({
  role: 'mysql',
  create: (name) => MysqlRecordStore.create(name),
  tables: ['`items`', '`docs`.`x`'],
  hasUniqueIndexes: true,
  resetDatabases: () => {
    sqls.$testReset();
  },
});
