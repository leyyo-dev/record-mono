import { describe, test } from 'vitest';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { recordStoreSuite, type RecordStoreSuiteFactory } from '@leyyo/record-testing';
import { CouchbaseRecordStore } from '@leyyo/record-couchbase';
import { vitestKit } from '@leyyo/test/vitest';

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
    vitestKit.useRealRun({
      package: '@leyyo/record-couchbase',
      target: 'Couchbase Server 8.0.3 (couchbase/server:8.0.3)',
      kind: 'container',
    });
    recordStoreSuite(2, create);
  },
  180_000,
);

describe.skipIf(url === undefined)('the limit of a regular expression (entity-730)', () => {
  vitestKit.useRealRun({
    package: '@leyyo/record-couchbase',
    target: 'Couchbase Server 8.0.3 (couchbase/server:8.0.3)',
    kind: 'container',
  });
  test('[record-t36] the worst accepted expressions run over 200 000 characters: REGEXP_CONTAINS (RE2) has no limit to reach', async () => {
    const { collection, dispose } = await create(`regex_${String(Date.now())}`);
    try {
      await collection.insert('long', { body: 'a'.repeat(200_000) });
      await collection.insert('match', { body: `${'a'.repeat(200_000)}b` });
      for (const pattern of [
        '/^a*a?a?a?a?b$/',
        `/a{0,15}${'a'.repeat(60)}b/`,
        '/^[^b]*a{0,7}a?b$/',
      ]) {
        const where = [
          { path: 'body', op: 'matches' as const, values: [pattern], isRegexAllowed: true },
        ];
        testMatch.same(
          (await collection.find({ where, isConsistent: true })).map((r) => r.key),
          ['match'],
          pattern,
        );
      }
    } finally {
      await dispose?.();
    }
  }, 180_000);
});
