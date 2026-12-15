import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { recordStoreSuite, recordStoreUniqueSuite } from '@leyyo/record-testing';
import {
  recordStores,
  StoreChangedError,
  StoreExistsError,
  StoreFailedError,
  StoreUnavailableError,
  type StoreValue,
  type StoreWriteOptions,
} from '@leyyo/record';

describe('memory store', () => {
  const create = async (name: string) => {
    recordStores.$testReset();
    const store = MemoryRecordStore.create(name.replaceAll('_', '-')).attach();
    await store.connect();
    return { collection: store.collection(name) };
  };
  recordStoreSuite(14, create);
  recordStoreUniqueSuite(14, 5, create);
});

test('[record-t4] pending writes stay private and rollback preserves a concurrent write', async () => {
  const store = MemoryRecordStore.create('isolated-rollback').attach();
  await store.connect();
  const records = store.collection('records');
  await records.insert('a', { n: 1 });
  const ready = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const failure = new Error('rollback');
  const pending = store.transaction(async (tx) => {
    const current = await tx.get(records, 'a');
    assert.ok(current);
    await tx.replace(records, current, { n: 2 });
    assert.equal((await tx.get(records, 'a'))?.value['n'], 2);
    ready.resolve(undefined);
    await release.promise;
    throw failure;
  });
  const rejected = assert.rejects(pending, (error: unknown) => error === failure);
  try {
    await ready.promise;
    const visible = await records.get('a');
    await records.replace('a', { n: 3 });
    release.resolve(undefined);
    await rejected;
    assert.equal((await records.get('a'))?.value['n'], 3);
    assert.equal(visible?.value['n'], 1);
  } finally {
    release.resolve(undefined);
    await store.close();
    recordStores.$testReset();
  }
});

test('[record-t5] a conflicting commit leaves all its collections unchanged', async () => {
  const store = MemoryRecordStore.create('isolated-commit').attach();
  await store.connect();
  const records = store.collection('records');
  const marks = store.collection('marks');
  await records.insert('a', { n: 1 });
  try {
    await assert.rejects(
      store.transaction(async (tx) => {
        await tx.insert(marks, 'audit', { n: 1 });
        const current = await tx.get(records, 'a');
        assert.ok(current);
        await tx.replace(records, current, { n: 2 });
        await records.replace('a', { n: 3 });
      }),
      StoreChangedError,
    );
    assert.equal((await records.get('a'))?.value['n'], 3);
    assert.equal(await marks.get('audit'), undefined);
  } finally {
    await store.close();
    recordStores.$testReset();
  }
});

test('[record-t6] commit checks unique indexes against concurrent disjoint inserts', async () => {
  const store = MemoryRecordStore.create('isolated-unique').attach();
  await store.connect();
  const records = store.collection('records');
  await records.ensureIndex({ name: 'unique_n', fields: ['n'], unique: true });
  try {
    await assert.rejects(
      store.transaction(async (tx) => {
        await tx.insert(records, 'pending', { n: 1 });
        await records.insert('outside', { n: 1 });
      }),
      StoreExistsError,
    );
    assert.equal(await records.get('pending'), undefined);
    assert.equal((await records.get('outside'))?.value['n'], 1);
    await store.transaction(async (tx) => {
      await tx.insert(records, 'pending', { n: 2 });
      await records.insert('parallel', { n: 3 });
    });
    assert.equal((await records.get('pending'))?.value['n'], 2);
    assert.equal((await records.get('parallel'))?.value['n'], 3);
  } finally {
    await store.close();
    recordStores.$testReset();
  }
});

test.each([false, true])(
  '[record-t7] a partial CAS claim clears only its own leases (replacement owner=%s)',
  async (transferred) => {
    const store = MemoryRecordStore.create('partial-claim').attach();
    await store.connect();
    const records = store.collection('records');
    await records.insert('first', { due: 0, label: 'first' });
    await records.insert('second', { due: 1, label: 'second' });
    const adapter = records as unknown as {
      writeReplace(
        key: string,
        value: StoreValue,
        options: StoreWriteOptions,
      ): Promise<string | undefined>;
    };
    const replace = adapter.writeReplace.bind(adapter);
    const writes = vi
      .spyOn(adapter, 'writeReplace')
      .mockImplementationOnce(replace)
      .mockImplementationOnce(async (...args) => {
        await replace(...args);
        await records.patch('first', { set: { label: 'edited' } });
        if (transferred) {
          await records.patch('second', { set: { 'lease.owner': 'other', 'lease.until': 900 } });
        }
        throw new Error('the second claim response was lost');
      });
    const request = {
      paths: { due: 'due', token: 'lease.owner', until: 'lease.until' },
      now: 10,
      limit: 2,
      until: 100,
      token: 'owner',
    };
    try {
      await assert.rejects(records.claimDue(request), StoreFailedError);
      assert.equal((await records.get('first'))?.value['label'], 'edited');
      const next = await records.claimDue({ ...request, token: 'next-owner' });
      assert.deepEqual(
        next.map((record) => record.key),
        transferred ? ['first'] : ['first', 'second'],
      );
      if (transferred) {
        assert.deepEqual((await records.get('second'))?.value['lease'], {
          owner: 'other',
          until: 900,
        });
      }
    } finally {
      writes.mockRestore();
      await store.close();
      recordStores.$testReset();
    }
  },
);

test('[record-t10] a memory store is open without connect(); close() still closes it', async () => {
  recordStores.$testReset();
  const store = MemoryRecordStore.create('never-connected').attach();
  const records = store.collection('records');
  await records.ensureCollection();
  await records.insert('a', { n: 1 });
  assert.deepEqual((await records.get('a'))?.value, { n: 1 });
  await store.close();
  await assert.rejects(records.get('a'), (e: unknown) => e instanceof StoreUnavailableError);
});
