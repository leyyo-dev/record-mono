import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { recordStores } from '@leyyo/record';
import { cosmosRecordPartitions, CosmosRecordStore } from '@leyyo/record-cosmos';

// Runs against an account or the emulator when DOCUMENT_COSMOS_ENDPOINT is set, with
// DOCUMENT_COSMOS_KEY and DOCUMENT_COSMOS_DATABASE (`leyyo_test` by default); skipped otherwise.
// Each run uses a container of its own and deletes it at the end. The Linux emulator (vnext-preview) runs it locally:
// ly-cosmos, DOCUMENT_COSMOS_ENDPOINT=http://localhost:38081 and its well-known key.
const env = testTool.envOf('DOCUMENT_COSMOS');
const endpoint = env['endpoint'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentCosmos.create(`${prefix}-doc`)
    .configure({
      endpoint: endpoint ?? '',
      key: env['key'] ?? '',
      database: env['database'] ?? 'leyyo_test',
      container: name,
    })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  const adapter = CosmosRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await collection.native.delete();
      await store.close();
    },
  };
};

describe.skipIf(endpoint === undefined)(
  'cosmos',
  () => {
    recordStoreSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    recordStoreUniqueSuite(2, 5, create);
  },
  120_000,
);

describe('partitions per isolation, without an account', () => {
  afterEach(() => {
    recordStores.$testReset();
  });

  test('[entity-t434] keys start with the isolation only with isolationKeys(true)', () => {
    assert.equal(CosmosRecordStore.create('plain').attach().hasIsolationKeys, false);
    assert.equal(
      CosmosRecordStore.create('iso').isolationKeys(true).attach().hasIsolationKeys,
      true,
    );
  });

  test('[entity-t435] the partition is the first segment of the key: the first isolation value', () => {
    const of = (key: string): string => cosmosRecordPartitions.of(key);
    assert.equal(of('t1::eu::42'), 't1');
    assert.equal(of('t1::eu::unique::code::A'), 't1');
    assert.equal(of('t1::counter'), 't1');
    assert.equal(of('_::TR'), '_');
    assert.equal(of('plain'), 'plain');
    assert.equal(of(''), '_');
    assert.equal(cosmosRecordPartitions.partitioner('items', 't2::9'), 't2');
  });
});
