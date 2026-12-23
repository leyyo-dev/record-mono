import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { MongoRecordStore } from '@leyyo/record-mongodb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real replica set when DOCUMENT_MONGODB_URL is set (with DOCUMENT_MONGODB_DATABASE,
// `leyyo_test`); skipped otherwise. Each run creates a database of its own and drops it at the end.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentMongodb.create(`${prefix}-doc`)
    .configure({
      url: url ?? '',
      database: `${env['database'] ?? 'leyyo_test'}_${name}`,
    })
    .attach();
  await store.connect();
  await store.collection(name).ensureCollection();
  const adapter = MongoRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await store.connected.db.dropDatabase();
      await store.close();
    },
  };
};

describe.skipIf(url === undefined)(
  'mongodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record-mongodb',
      target: 'MongoDB 8 (mongo:8)',
      kind: 'container',
    });
    recordStoreSuite(2, create);
    recordStoreUniqueSuite(2, 5, create);
  },
  120_000,
);
