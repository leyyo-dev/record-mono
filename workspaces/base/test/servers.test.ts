import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { CouchbaseRecordStore } from '@leyyo/record-couchbase';
import { MongoRecordStore } from '@leyyo/record-mongodb';
import { MssqlRecordStore } from '@leyyo/record-mssql';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { OracleRecordStore } from '@leyyo/record-oracle';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import { recordCollectionSuite } from '@leyyo/record-testing';
import type { SqlServerOptions } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';

// The record layer on real servers, each when its keys are set (the keys of the drivers' configs);
// skipped otherwise. Each run makes a place of its own (a schema, a database, a scope) and removes
// it at the end.
const SERVER_MS = 240_000;

const sql = (prefix: string): SqlServerOptions => {
  const env = testTool.envOf(prefix);
  return {
    host: env['host'] ?? '',
    port: env['port'] === undefined ? undefined : Number(env['port']),
    database: env['database'] ?? '',
    user: env['user'] ?? '',
    password: env['password'],
  };
};

describe.skipIf(testTool.envOf('SQL_POSTGRES')['host'] === undefined)(
  'postgres',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const database = SqlPostgres.create(`${prefix}-db`).configure(sql('SQL_POSTGRES')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${name}`);
      const store = PostgresRecordStore.create(prefix).database(database).schema(name).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MYSQL')['host'] === undefined)(
  'mysql',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'MySQL 8.4 (mysql:8.4)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const database = SqlMysql.create(`${prefix}-db`).configure(sql('SQL_MYSQL')).attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${name}`);
      const store = MysqlRecordStore.create(prefix).database(database).schema(name).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP DATABASE IF EXISTS ${name}`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

describe.skipIf(testTool.envOf('SQL_MSSQL')['host'] === undefined)(
  'mssql',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const database = SqlMssql.create(`${prefix}-db`)
        .configure(sql('SQL_MSSQL'))
        .native({ options: { trustServerCertificate: true } })
        .attach();
      await database.connect();
      await database.execute(`CREATE SCHEMA ${name}`);
      const store = MssqlRecordStore.create(prefix).database(database).schema(name).attach();
      await store.connect();
      return {
        store,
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
    });
  },
  SERVER_MS,
);

// SQL_ORACLE_USER may create and drop users (system): each run is a user of its own.
describe.skipIf(testTool.envOf('SQL_ORACLE')['host'] === undefined)(
  'oracle',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const database = SqlOracle.create(`${prefix}-db`).configure(sql('SQL_ORACLE')).attach();
      await database.connect();
      await database.execute(`CREATE USER "${name}" NO AUTHENTICATION`);
      await database.execute(`ALTER USER "${name}" QUOTA UNLIMITED ON USERS`);
      const store = OracleRecordStore.create(prefix).database(database).schema(name).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await database.execute(`DROP USER "${name}" CASCADE`);
          await database.close();
        },
      };
    });
  },
  SERVER_MS,
);

const mongo = testTool.envOf('DOCUMENT_MONGODB');
describe.skipIf(mongo['url'] === undefined)(
  'mongodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'MongoDB 8 (mongo:8)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const document = DocumentMongodb.create(`${prefix}-doc`)
        .configure({
          url: mongo['url'] ?? '',
          database: `${mongo['database'] ?? 'leyyo_test'}_${name}`,
        })
        .attach();
      await document.connect();
      const store = MongoRecordStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await document.connected.db.dropDatabase();
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);

const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
describe.skipIf(couchbase['url'] === undefined)(
  'couchbase',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'Couchbase Server 8.0.3 (couchbase/server:8.0.3)',
      kind: 'container',
    });
    recordCollectionSuite(async (name) => {
      const prefix = name.replaceAll('_', '-');
      const document = DocumentCouchbase.create(`${prefix}-doc`)
        .configure({
          url: couchbase['url'] ?? '',
          username: couchbase['username'] ?? '',
          password: couchbase['password'] ?? '',
          bucket: couchbase['bucket'] ?? 'leyyo_test',
          scope: name,
        })
        .attach();
      await document.connect();
      const manager = document.connected.bucket.collections();
      await manager.createScope(name);
      const store = CouchbaseRecordStore.create(prefix).store(document).attach();
      await store.connect();
      return {
        store,
        dispose: async () => {
          await manager.dropScope(name);
          await document.close();
        },
      };
    });
  },
  SERVER_MS,
);
