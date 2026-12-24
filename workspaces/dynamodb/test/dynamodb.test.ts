import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { dynamodb } from '@leyyo/document-dynamodb/sdk';
import { documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import { recordStores } from '@leyyo/record';
import { DocumentRecordStore } from '@leyyo/record-document';
import { recordStoreSuite, type RecordStoreSuiteFactory } from '@leyyo/record-testing';
import { DynamoRecordStore } from '@leyyo/record-dynamodb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against DynamoDB Local when DOCUMENT_DYNAMODB_ENDPOINT is set; skipped otherwise. Each run
// uses a table prefix of its own and deletes its table at the end.
const endpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];

const create: RecordStoreSuiteFactory = async (name) => {
  const prefix = name.replaceAll('_', '-');
  const store = DocumentDynamodb.create(`${prefix}-doc`)
    .configure({ endpoint: endpoint ?? '', region: 'local', tablePrefix: `leyyo_test_${name}_` })
    .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  const adapter = DynamoRecordStore.create(prefix).store(store).attach();
  await adapter.connect();
  return {
    collection: adapter.collection(name),
    dispose: async () => {
      await store.connected.raw.send(
        new dynamodb.DeleteTableCommand({ TableName: collection.table }),
      );
      await store.close();
    },
  };
};

class OtherRecordStore extends DocumentRecordStore<DocumentMemory> {
  constructor() {
    super('memory', 'other', undefined, DocumentMemory);
  }
}

describe('dynamodb capabilities', () => {
  afterEach(() => {
    recordStores.$testReset();
    documents.$testReset();
  });

  test('[record-t98] the DynamoDB store says that indexes may be made at the same time; another document store does not', () => {
    DocumentDynamodb.create('main').configure({ region: 'local' }).attach();
    const store = DynamoRecordStore.create().store('main').attach();
    assert.deepEqual(store.capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasConcurrentIndexes: true,
    });
    documents.$testReset();
    DocumentMemory.create('main').configure({}).attach();
    assert.equal(new OtherRecordStore().capabilities.hasConcurrentIndexes, undefined);
  });
});

describe.skipIf(endpoint === undefined)(
  'dynamodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record-dynamodb',
      target: 'DynamoDB Local (amazon/dynamodb-local:latest)',
      kind: 'emulator',
    });
    recordStoreSuite(2, create);

    test('[record-t99] indexes of one collection and of two asked at once are all made and answer queries', async () => {
      const name = `ix_${Date.now().toString(36)}`;
      const store = DocumentDynamodb.create('indexes-doc')
        .configure({
          endpoint: endpoint ?? '',
          region: 'local',
          tablePrefix: `leyyo_test_${name}_`,
          // The only writer of its tables: a new index settles 120 ms instead of 65 s.
          indexRefreshMs: 20,
        })
        .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
        .attach();
      await store.connect();
      const adapter = DynamoRecordStore.create('indexes').store(store).attach();
      await adapter.connect();
      const collections = ['one', 'two'].map((c) => adapter.collection(c));
      const paths = ['a', 'b', 'c'];
      try {
        for (const col of collections) {
          await col.ensureCollection();
          await col.insert('k1', { a: 1, b: 1, c: 1 });
          await col.insert('k2', { a: 2, b: 2, c: 2 });
        }
        await Promise.all(
          collections.flatMap((col) =>
            paths.map((path) => col.ensureIndex({ name: `ix_${path}`, fields: [path] })),
          ),
        );
        for (const col of collections) {
          const { usable } = await store.indexes.of(store.collection(col.name).table);
          assert.deepEqual(usable.map((u) => u.name).sort(), ['ix_a', 'ix_b', 'ix_c']);
          for (const path of paths) {
            const found = await col.find({ where: [{ path, op: 'eq', values: [2] }] });
            assert.deepEqual(
              found.map((r) => r.key),
              ['k2'],
              path,
            );
          }
        }
      } finally {
        for (const col of collections) {
          await store.connected.raw.send(
            new dynamodb.DeleteTableCommand({ TableName: store.collection(col.name).table }),
          );
        }
        await store.close();
      }
    });
  },
  120_000,
);
