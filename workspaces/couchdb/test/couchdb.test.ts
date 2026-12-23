import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentCouchdb } from '@leyyo/document-couchdb';
import { recordStores } from '@leyyo/record';
import {
  recordCollectionSuite,
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { CouchdbRecordStore } from '@leyyo/record-couchdb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a server when DOCUMENT_COUCHDB_URL is set, with DOCUMENT_COUCHDB_USERNAME and
// DOCUMENT_COUCHDB_PASSWORD; skipped otherwise. Each run uses a database of its own,
// leyyo_test_<name>, and drops it at the end. ly-couchdb of the leyyo catalog runs it locally:
// DOCUMENT_COUCHDB_URL=http://127.0.0.1:35984.
const env = testTool.envOf('DOCUMENT_COUCHDB');
const url = env['url'];
const SERVER_MS = 240_000;

/** A connected document store on a database of its own, and how to drop it. */
async function documentStore(
  name: string,
): Promise<{ store: DocumentCouchdb; drop: () => Promise<void> }> {
  const prefix = name.replaceAll('_', '-');
  const database = `leyyo_test_${name}`.toLowerCase();
  const store = DocumentCouchdb.create(`${prefix}-doc`)
    .configure({
      url: url ?? '',
      username: env['username'],
      password: env['password'],
      database,
    })
    .attach();
  await store.connect();
  return {
    store,
    drop: async () => {
      await store.native.db.destroy(database).catch(() => undefined);
      await store.close();
    },
  };
}

const create: RecordStoreSuiteFactory = async (name) => {
  const { store, drop } = await documentStore(name);
  await store.collection(name).ensureCollection();
  const adapter = CouchdbRecordStore.create(name.replaceAll('_', '-')).store(store).attach();
  await adapter.connect();
  return { collection: adapter.collection(name), dispose: drop };
};

describe.skipIf(url === undefined)(
  'couchdb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record-couchdb',
      target: 'CouchDB 3.5 (couchdb:3.5)',
      kind: 'container',
    });
    recordStoreSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    recordStoreUniqueSuite(2, 5, create);
    recordCollectionSuite(async (name) => {
      const { store, drop } = await documentStore(name);
      const adapter = CouchdbRecordStore.create(name.replaceAll('_', '-')).store(store).attach();
      await adapter.connect();
      return { store: adapter, dispose: drop };
    });
  },
  SERVER_MS,
);

describe('capabilities, without a server', () => {
  afterEach(() => {
    recordStores.$testReset();
    documents.$testReset();
  });

  /** A record store over a document store that never connects. */
  const unopened = (): CouchdbRecordStore => {
    DocumentCouchdb.create().configure({ url: 'http://127.0.0.1:1', database: 'x' }).attach();
    return CouchdbRecordStore.create().attach();
  };

  test('[record-t20] no transactions, no unique indexes; claims, expiry and the clock fall back', () => {
    const store = unopened();
    assert.equal(store.tech, 'couchdb');
    testMatch.same(store.capabilities, { hasUniqueIndexes: false, hasTransactions: false });
    testMatch.same(store.recordCapabilities, {
      claimDue: 'fallback',
      expire: 'fallback',
      clock: 'fallback',
    });
  });

  test('[record-t21] a transaction is a developer error: CouchDB writes one document atomically', async () => {
    const store = unopened();
    const error = await testTool.rejectionOf(() => store.transaction(() => Promise.resolve()));
    assert.ok(error instanceof DeveloperError);
  });
});
