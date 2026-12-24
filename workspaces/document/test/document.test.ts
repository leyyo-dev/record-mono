import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { container, DeveloperError, token } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentConflictError,
  DocumentRegexLimitError,
  documents,
  type DocumentBase,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import { recordStores, StoreRegexLimitError, StoreUnavailableError } from '@leyyo/record';
import { recordStoreSuite, recordStoreUniqueSuite } from '@leyyo/record-testing';
import {
  DocumentRecordStore,
  DocumentRecordStoreSetup,
  type DocumentRecordStoreOptions,
} from '@leyyo/record-document';

/** The adapter on the memory document store, as the database adapters are on theirs. */
class MemoryAdapter extends DocumentRecordStore<DocumentMemory> {
  static create(name?: string): DocumentRecordStoreSetup<MemoryAdapter, DocumentMemory> {
    return new DocumentRecordStoreSetup(name, (o, n) => new MemoryAdapter(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentMemory>>>,
  ) {
    super('memory', name, options.store, DocumentMemory);
  }
}

describe('on a memory document store', () => {
  const create = async (name: string) => {
    recordStores.$testReset();
    documents.$testReset();
    const prefix = name.replaceAll('_', '-');
    const store = DocumentMemory.create(`${prefix}-doc`).configure({}).attach();
    const adapter = MemoryAdapter.create(prefix).store(store).attach();
    await adapter.connect();
    return {
      collection: adapter.collection(name),
      // The memory document store stops nothing: its driver's error stands in for a database's.
      abort: async <T>(write: () => Promise<T>): Promise<T> => {
        const proto = Object.getPrototypeOf(store.collection(name)) as {
          insert(key: string, value: unknown): Promise<string | undefined>;
        };
        const stopped = vi
          .spyOn(proto, 'insert')
          .mockRejectedValueOnce(
            new DocumentConflictError({ connection: store.name, driver: store.tech, op: 'insert' }),
          );
        try {
          return await write();
        } finally {
          stopped.mockRestore();
        }
      },
    };
  };
  recordStoreSuite(2, create);
  recordStoreUniqueSuite(2, 5, create);
});

describe('setup', () => {
  afterEach(() => {
    recordStores.$testReset();
    documents.$testReset();
  });

  test('[entity-t436] finds the document store by its name, connects it and maps its errors', async () => {
    const store = DocumentMemory.create('main').configure({}).attach();
    const adapter = MemoryAdapter.create().store('main').attach();
    assert.equal(adapter.isConnected, false);
    assert.throws(() => adapter.native, DeveloperError);
    await adapter.connect();
    assert.equal(store.isConnected, true);
    assert.equal(adapter.native, store);
    testMatch.same(adapter.capabilities, { hasUniqueIndexes: true, hasTransactions: true });
    await adapter.close();
    assert.equal(store.isConnected, true);
    await assert.rejects(adapter.collection('items').get('k'), StoreUnavailableError);
  });

  test('[entity-t753] connect makes no collection and no index of the document store; ensureCollection does', async () => {
    const store = DocumentMemory.create('main').configure({}).attach();
    const proto = Object.getPrototypeOf(store.collection('probe')) as {
      ensureCollection(): Promise<void>;
      ensureIndex(index: unknown): Promise<void>;
    };
    const collections = vi.spyOn(proto, 'ensureCollection');
    const indexes = vi.spyOn(proto, 'ensureIndex');
    const adapter = MemoryAdapter.create().store('main').attach();
    await adapter.connect();
    assert.equal(collections.mock.calls.length, 0);
    assert.equal(indexes.mock.calls.length, 0);
    await adapter.collection('items').ensureCollection();
    assert.equal(collections.mock.calls.length, 1);
    vi.restoreAllMocks();
  });

  test('[record-t103] ensureCollection and ensureIndex hand the indexes on as they are given, a descending one too', async () => {
    recordStores.$testReset();
    documents.$testReset();
    const store = DocumentMemory.create('indexed-doc').configure({}).attach();
    const adapter = MemoryAdapter.create('indexed').store(store).attach();
    await adapter.connect();
    const proto = Object.getPrototypeOf(store.collection('items')) as {
      ensureCollection(indexes: unknown): Promise<void>;
      ensureIndex(index: unknown): Promise<void>;
    };
    const collections = vi.spyOn(proto, 'ensureCollection');
    const made = vi.spyOn(proto, 'ensureIndex');
    const newest = { name: 'ix_items_newest', fields: ['createdAt'], isDescending: true };
    const items = adapter.collection('items');
    await items.ensureCollection([newest]);
    await items.ensureIndex(newest);
    assert.deepEqual(collections.mock.calls, [[[newest]]]);
    assert.deepEqual(made.mock.calls, [[newest]]);
  });

  test('[entity-t437] a missing name or a store of another kind is a developer error', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(() =>
        MemoryAdapter.create('none').store('missing').attach().connect(),
      ),
      'leyyo.document.not-found',
    );
    const key = token<DocumentMemory>('test.entity.document.NotAStore');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- a value of another kind on purpose
    container.provide(key, { useValue: {} as DocumentBase as DocumentMemory });
    assert.equal(
      await testTool.rejectionCodeOf(() =>
        MemoryAdapter.create('wrong').store(key).attach().connect(),
      ),
      'leyyo.record.store.wrong-connection',
    );
  });
});

describe('regular expressions of callers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    recordStores.$testReset();
    documents.$testReset();
  });

  test('[entity-t747] the match limit of the store is StoreRegexLimitError of the adapter', async () => {
    const store = DocumentMemory.create('limit-doc').configure({}).attach();
    const adapter = MemoryAdapter.create().store(store).attach();
    await adapter.connect();
    vi.spyOn(
      Object.getPrototypeOf(store.collection('tags')) as { find: () => unknown },
      'find',
    ).mockRejectedValue(new DocumentRegexLimitError({ collection: 'tags' }));
    await assert.rejects(
      adapter.collection('tags').find({ where: [] }),
      (e: unknown) =>
        e instanceof StoreRegexLimitError &&
        e.params['connection'] === adapter.name &&
        e.params['driver'] === adapter.tech,
    );
  });
});
