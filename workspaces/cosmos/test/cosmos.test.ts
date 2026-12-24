import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentStoreError } from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import {
  recordStoreSuite,
  recordStoreUniqueSuite,
  type RecordStoreSuiteFactory,
} from '@leyyo/record-testing';
import { recordStores, StoreRegexLimitError } from '@leyyo/record';
import { cosmosRecordPartitions, CosmosRecordStore } from '@leyyo/record-cosmos';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against an account or the emulator when DOCUMENT_COSMOS_ENDPOINT is set, with
// DOCUMENT_COSMOS_KEY and DOCUMENT_COSMOS_DATABASE (`leyyo_test` by default); skipped otherwise.
// Each run uses a container of its own and deletes it at the end. The Linux emulator (vnext-preview) runs it locally:
// ly-cosmos, DOCUMENT_COSMOS_ENDPOINT=http://localhost:38081 and its well-known key.
const env = testTool.envOf('DOCUMENT_COSMOS');
const endpoint = env['endpoint'];
const IS_LOCAL = /localhost|127\.0\.0\.1/.test(endpoint ?? '');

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
    vitestKit.useRealRun({
      package: '@leyyo/record-cosmos',
      target: IS_LOCAL
        ? 'Azure Cosmos DB emulator (mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview)'
        : 'Azure Cosmos DB',
      kind: IS_LOCAL ? 'emulator' : 'account',
    });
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

describe('the limit of a regular expression (entity-730)', () => {
  afterEach(() => {
    recordStores.$testReset();
  });

  test('[record-t34] status 400 with error 4003 of Cosmos DB is StoreRegexLimitError, other errors stay', async () => {
    const adapter = CosmosRecordStore.create('regex').attach();
    const failure = (code: number, inner: number): DocumentStoreError =>
      DocumentStoreError.from(
        Object.assign(new Error(''), { code, body: { errors: [{ code: inner }] } }),
        {},
      );
    const limit = await testTool.rejectionOf(
      adapter.mapped({ op: 'find' }, () => Promise.reject(failure(400, 4003))),
    );
    assert.ok(limit instanceof StoreRegexLimitError);
    for (const [code, inner] of [
      [400, 1],
      [429, 4003],
    ] as const) {
      const other = await testTool.rejectionOf(
        adapter.mapped({ op: 'find' }, () => Promise.reject(failure(code, inner))),
      );
      assert.ok(!(other instanceof StoreRegexLimitError));
    }
  });

  test.skipIf(endpoint === undefined)(
    '[record-t35] on the emulator a match over 200 000 characters is StoreRegexLimitError; a shorter one runs',
    async () => {
      const { collection, dispose } = await create(`regex_${String(Date.now())}`);
      try {
        const where = [
          {
            path: 'body',
            op: 'matches' as const,
            values: ['/^a*a?a?a?a?b$/'],
            isRegexAllowed: true,
          },
        ];
        await collection.insert('short', { body: `${'a'.repeat(50_000)}b` });
        testMatch.same(
          (await collection.find({ where })).map((r) => r.key),
          ['short'],
        );
        await collection.insert('long', { body: 'a'.repeat(200_000) });
        const error = await testTool.rejectionOf(collection.find({ where }));
        assert.ok(error instanceof StoreRegexLimitError, String(error));
      } finally {
        await dispose?.();
      }
    },
    120_000,
  );
});
