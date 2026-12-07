import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { recordStoreSuite, type RecordStoreSuiteFactory } from '@leyyo/record-testing';
import { CouchbaseRecordStore } from '@leyyo/record-couchbase';

// Runs against a real server when DOCUMENT_COUCHBASE_URL is set (with DOCUMENT_COUCHBASE_USERNAME,
// DOCUMENT_COUCHBASE_PASSWORD and DOCUMENT_COUCHBASE_BUCKET, `leyyo_test`); skipped otherwise.
// Each run creates a scope of its own and drops it at the end.
const env = testTool.envOf('DOCUMENT_COUCHBASE');
const url = env['url'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentCouchbase.create(`${prefix}-doc`)
    .configure({
      url: url ?? '',
      username: env['username'] ?? '',
      password: env['password'] ?? '',
      bucket: env['bucket'] ?? 'leyyo_test',
      scope: name,
    })
    .attach();
  await store.connect();
  const manager = store.connected.bucket.collections();
  await manager.createScope(name);
  const collection = store.collection(name);
  // Creates the collection and waits until it takes requests.
  await collection.ensureCollection();
  await store.native.query(`CREATE PRIMARY INDEX ON ${collection.keyspace}`);
  const adapter = CouchbaseRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await manager.dropScope(name);
      await store.close();
    },
  };
};

describe.skipIf(url === undefined)(
  'couchbase',
  () => {
    recordStoreSuite(2, create);
  },
  180_000,
);
