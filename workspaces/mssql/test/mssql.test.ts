import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, StoreRegexLimitError } from '@leyyo/record';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { MssqlRecordStore } from '@leyyo/record-mssql';
import { SqlDatabaseError, sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { vitestKit } from '@leyyo/test/vitest';
import { sqlPlanSuite } from '../../../test/sql-plan.ts';
import { sqlSetupSuite } from '../../../test/sql-setup.ts';

// Runs against a real server when SQL_MSSQL_HOST is set, with the other SQL_MSSQL_* keys of the
// driver's config (SQL Server 2025 or Azure SQL); skipped otherwise. Each run creates a schema of
// its own and drops it at the end.
const env = testTool.envOf('SQL_MSSQL');
const isSet = env['host'] !== undefined;

/** The options of the server, from the SQL_MSSQL_* keys of the driver's config. */
const server = (): SqlServerOptions => ({
  host: env['host'] ?? '',
  port: env['port'] === undefined ? undefined : Number(env['port']),
  database: env['database'] ?? '',
  user: env['user'] ?? '',
  password: env['password'],
});

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const database = SqlMssql.create(`${prefix}-db`)
    .configure(server())
    .native({ options: { trustServerCertificate: true } })
    .attach();
  await database.connect();
  await database.execute(`CREATE SCHEMA ${name}`);
  const store = MssqlRecordStore.create(prefix).database(database).schema(name).attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      const { rows } = await database.execute<{ name: string }>(
        `SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID('${name}')`,
      );
      for (const row of rows) {
        await database.execute(`DROP TABLE [${name}].[${row.name}]`);
      }
      await database.execute(`DROP SCHEMA [${name}]`);
      await database.close();
    },
  };
};

describe.skipIf(!isSet)('mssql', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe.skipIf(!isSet)('mssql indexes', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  // The computed column of a field in the index of record-mssql before record-60.
  const oldColumn = (table: string, name: string, path: string): string =>
    `ALTER TABLE ${table} ADD [${name}] AS ` +
    `CAST(JSON_VALUE(CAST([value] AS nvarchar(max)), '$."${path}"') AS nvarchar(450))`;
  sqlPlanSuite({
    create,
    // The plan of the run itself (its XML), which comes as a second result.
    explain: async (store, sql, params) => {
      assert.ok(store instanceof MssqlRecordStore);
      const request = store.native.native.request();
      params.forEach((value, i) => {
        request.input(`p${String(i)}`, value);
      });
      const result = await request.query(`SET STATISTICS XML ON; ${sql}; SET STATISTICS XML OFF;`);
      const [, plan] = result.recordsets as unknown as Record<string, unknown>[][];
      return Object.values(plan?.[0] ?? {})
        .map(String)
        .join('\n');
    },
    // With fewer, SQL Server scans the table and sorts, which is cheaper there.
    rows: 20_000,
    analyze: (table) => [`UPDATE STATISTICS ${table}`],
    sort: /PhysicalOp="Sort"/,
    oldIndex: (table, name) => [
      oldColumn(table, `${name}_0`, 'state'),
      oldColumn(table, `${name}_1`, 'n'),
      `CREATE INDEX [${name}] ON ${table} ([${name}_0], [${name}_1])`,
    ],
    dropIndex: (table, name) => [
      `DROP INDEX [${name}] ON ${table}`,
      `ALTER TABLE ${table} DROP COLUMN [${name}_0], [${name}_1]`,
    ],
  });
});

describe.skipIf(!isSet)('the schema of the store', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  test('[record-t12] a collection creates the schema of .schema(...) when it is missing', async () => {
    const name = `fleet_${String(Date.now())}`;
    const database = SqlMssql.create('fleet-db')
      .configure(server())
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await database.connect();
    try {
      const store = MssqlRecordStore.create('fleet').database(database).schema(name).attach();
      await store.connect();
      const collection = store.collection('bikes');
      await collection.ensureCollection();
      await collection.insert('b1', { model: 'city' });
      testMatch.like(await collection.get('b1'), { key: 'b1', value: { model: 'city' } });
    } finally {
      await database.execute(
        `IF OBJECT_ID(N'[${name}].[bikes]', N'U') IS NOT NULL DROP TABLE [${name}].[bikes]`,
      );
      await database.execute(`IF SCHEMA_ID(N'${name}') IS NOT NULL DROP SCHEMA [${name}]`);
      await database.close();
      recordStores.$testReset();
      sqls.$testReset();
    }
  });
});

sqlSetupSuite({
  role: 'mssql',
  create: (name) => MssqlRecordStore.create(name),
  tables: ['[items]', '[docs].[x]'],
  keyOrder: 'd.[key] ASC',
  hasKeyInIndex: false,
  hasUniqueIndexes: false,
  // `columns|definitions`: the computed columns of the index as `sys.computed_columns` writes
  // them (the form of SQL Server, not read on a server here: record-60).
  indexDetail: (index) =>
    [
      index.fields.length * 3,
      ...index.fields.flatMap((f) => {
        const path = `$${f
          .split('.')
          .map((s) => `."${s}"`)
          .join('')}`;
        return [
          `(case when substring(CONVERT([nvarchar](max),json_query([value],'${path}' WITH ARRAY WRAPPER)),(2),(1))=N'"' then (5) end)`,
          `(case when substring(CONVERT([nvarchar](max),json_query([value],'${path}' WITH ARRAY WRAPPER)),(2),(1)) like N'[-0-9]' then TRY_CAST(json_value([value],'${path}' RETURNING nvarchar(max)) AS [float]) else (0) end)`,
          `(CONVERT([nvarchar](250),case when substring(CONVERT([nvarchar](max),json_query([value],'${path}' WITH ARRAY WRAPPER)),(2),(1))=N'"' then json_value([value],'${path}' RETURNING nvarchar(max)) else N'' end) collate Latin1_General_100_BIN2_UTF8)`,
        ];
      }),
    ].join('|'),
  hasIndexPaths: true,
  resetDatabases: () => {
    sqls.$testReset();
  },
});

describe('the limit of a regular expression (entity-730)', () => {
  afterEach(async () => {
    await testResets.$testRun();
  });

  test('[record-t30] error 19311 (a text over the 2 MB of REGEXP_LIKE) is StoreRegexLimitError, other errors stay', () => {
    const database = SqlMssql.create('regex-db')
      .configure({ host: '127.0.0.1', database: 'regex', user: 'u' })
      .attach();
    const store = MssqlRecordStore.create('regex').database(database).attach();
    const error = SqlDatabaseError.from(Object.assign(new Error('too long'), { number: 19311 }), {
      database: 'regex-db',
    });
    assert.ok(store.mapError(error, { op: 'list' }) instanceof StoreRegexLimitError);
    const other = SqlDatabaseError.from(Object.assign(new Error('other'), { number: 102 }), {});
    assert.equal(store.mapError(other, { op: 'list' }), other);
  });

  test.skipIf(!isSet)(
    '[record-t31] on a real server the worst accepted expression runs over 200 000 characters; a text over 2 MB is StoreRegexLimitError',
    async () => {
      const { collection, dispose } = await create(`regex_${String(Date.now())}`);
      assert.ok(dispose);
      try {
        const pattern = '/^a*a?a?a?a?b$/';
        const where = [
          { path: 'body', op: 'matches' as const, values: [pattern], isRegexAllowed: true },
        ];
        await collection.insert('long', { body: 'a'.repeat(200_000) });
        await collection.insert('match', { body: `${'a'.repeat(200_000)}b` });
        testMatch.same(
          (await collection.find({ where })).map((r) => r.key),
          ['match'],
        );
        await collection.insert('huge', { body: 'a'.repeat(3_000_000) });
        const error = await testTool.rejectionOf(collection.find({ where }));
        assert.ok(error instanceof StoreRegexLimitError, String(error));
      } finally {
        await dispose();
      }
    },
    120_000,
  );
});
