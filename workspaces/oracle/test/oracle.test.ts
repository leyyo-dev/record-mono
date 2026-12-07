import { describe, test } from 'vitest';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { StoreWhere } from '@leyyo/record';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { OracleRecordStore } from '@leyyo/record-oracle';
import { sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlOracle } from '@leyyo/sql-oracle';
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
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe.skipIf(!isSet)('what is particular to Oracle', () => {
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

sqlSetupSuite({
  role: 'oracle',
  create: (name) => OracleRecordStore.create(name),
  tables: ['"items"', '"docs"."x"'],
  hasUniqueIndexes: true,
  resetDatabases: () => {
    sqls.$testReset();
  },
});
