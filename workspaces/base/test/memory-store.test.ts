import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { MemoryRecordStore, MemoryStoreCollection } from '@leyyo/record/testing';
import { recordStoreSuite, recordStoreUniqueSuite } from '@leyyo/record-testing';
import { DeveloperError, errorTexts } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  RecordConflictError,
  recordStores,
  storeMatcher,
  StoreAbortedError,
  StoreChangedError,
  StoreExistsError,
  StoreFailedError,
  StoreMissingError,
  StoreRegexLimitError,
  StoreUnavailableError,
  type StoreOrder,
  type StoreQuery,
  type StoreRecord,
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

test('[record-t85] a store collection whose find ignores after is refused by its name where the page comes back; a record written again behind the place is none', async () => {
  recordStores.$testReset();
  const store = MemoryRecordStore.create('deaf-store').attach();
  /** A collection written outside the repo that reads no `after`. */
  class DeafCollection extends MemoryStoreCollection {
    protected override readQuery(query: StoreQuery): Promise<StoreRecord[]> {
      const { after, ...rest } = query;
      return super.readQuery(after === undefined ? query : rest);
    }
  }
  const deaf = new DeafCollection(store, 'records');
  const heard = store.collection('records');
  try {
    for (const [i, rank] of [1, 1, 1, 2, 2, 3].entries()) {
      await heard.insert(`r${String(i)}`, { rank, n: i });
    }
    for (const direction of ['asc', 'desc'] as const) {
      const orderBy = [{ path: 'rank', direction }] as const;
      const first = await deaf.find({ orderBy, limit: 2 });
      const last = first.at(-1);
      assert.ok(last !== undefined);
      const after = storeMatcher.position(last, orderBy);
      // The first page again: it holds the record of the place.
      const error = await deaf.find({ orderBy, limit: 2, after }).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof DeveloperError);
      assert.equal(error.code, 'leyyo.record.store.ignored-after');
      assert.match(error.message, /deaf-store \(memory\) ignores after/);
      assert.equal(error.params['collection'], 'records');
      assert.equal(error.params['connection'], 'deaf-store');
      // With another limit, or without one, the page holds it too.
      await assert.rejects(deaf.find({ orderBy, after }), DeveloperError);
      await assert.rejects(deaf.find({ orderBy, limit: 5, after }), DeveloperError);
      // A store that reads it answers the records behind the place.
      const second = await heard.find({ orderBy, limit: 2, after });
      assert.equal(second.length, 2);
      assert.ok(second.every((r) => !first.some((f) => f.key === r.key)));
    }
    // The record of the place written again, so that it now stands behind the place, belongs
    // to the next page: the same key, other order values.
    const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
    const [placed] = await heard.find({ orderBy, limit: 1 });
    assert.ok(placed !== undefined);
    const after = storeMatcher.position(placed, orderBy);
    await heard.upsert(placed.key, { rank: 9 });
    const rest = await heard.find({ orderBy, after });
    assert.equal(rest.at(-1)?.key, placed.key);
    // A select without the order path leaves nothing to tell the place by.
    assert.equal((await deaf.find({ orderBy, after, select: ['n'] })).length, 6);
  } finally {
    await store.close();
    recordStores.$testReset();
  }
});

test('[record-t91] the memory store ends an order with the key in the direction of its last path, in a find and in its pages by after', async () => {
  recordStores.$testReset();
  const store = MemoryRecordStore.create('directed').attach();
  const records = store.collection('records');
  try {
    // Written in no order of the keys.
    for (const i of [3, 0, 5, 1, 4, 2, 7, 6]) {
      await records.insert(`k${String(i)}`, { rank: i % 2, ...(i < 6 ? { m: i % 3 } : {}) });
    }
    const keys = async (query: StoreQuery): Promise<string[]> =>
      (await records.find(query)).map((r) => r.key);
    const asc = [{ path: 'rank', direction: 'asc' }] as const;
    const desc = [{ path: 'rank', direction: 'desc' }] as const;
    assert.equal(storeMatcher.keyDirection(asc), 'asc');
    assert.equal(storeMatcher.keyDirection(desc), 'desc');
    assert.equal(storeMatcher.keyDirection([]), 'asc');
    assert.equal(storeMatcher.keyDirection([...desc, ...asc]), 'asc');
    assert.deepEqual(await keys({ orderBy: asc }), [
      'k0',
      'k2',
      'k4',
      'k6',
      'k1',
      'k3',
      'k5',
      'k7',
    ]);
    // Descending is the ascending order reversed.
    assert.deepEqual(await keys({ orderBy: desc }), [
      'k7',
      'k5',
      'k3',
      'k1',
      'k6',
      'k4',
      'k2',
      'k0',
    ]);
    // The pages by after are the whole read, whatever the directions.
    const orders: (readonly StoreOrder[])[] = [
      asc,
      desc,
      [...desc, { path: 'm', direction: 'asc' }],
      [...asc, { path: 'm', direction: 'desc' }],
    ];
    for (const orderBy of orders) {
      const whole = await records.find({ orderBy });
      for (const limit of [1, 3]) {
        const found: StoreRecord[] = [];
        for (;;) {
          const last = found.at(-1);
          const page = await records.find({
            orderBy,
            limit,
            ...(last === undefined ? {} : { after: storeMatcher.position(last, orderBy) }),
          });
          found.push(...page);
          if (page.length < limit) {
            break;
          }
        }
        assert.deepEqual(
          found.map((r) => r.key),
          whole.map((r) => r.key),
        );
      }
    }
  } finally {
    await store.close();
    recordStores.$testReset();
  }
});

test('[record-t104] a taken unique value answers a caller with the key only, while the service reads the store, collection and index', async () => {
  const store = MemoryRecordStore.create('answers').attach();
  await store.connect();
  const records = store.collection('people');
  await records.ensureIndex({ name: 'unique_email', fields: ['email'], unique: true });
  await records.insert('a', { email: 'x' });
  try {
    const taken = await testTool.rejectionOf(records.insert('b', { email: 'x' }));
    assert.ok(taken instanceof StoreExistsError);
    assert.equal(taken.params['connection'], 'answers');
    assert.equal(taken.params['collection'], 'people');
    assert.equal(taken.params['index'], 'unique_email');
    assert.ok(taken.message.includes('people'));
    const json = taken.toPublicJSON();
    assert.deepEqual(json.params, { key: 'b' });
    assert.equal(json.message, 'The record b already exists');
    assert.equal(errorTexts.localize(taken), json.message);
  } finally {
    await store.close();
    recordStores.$testReset();
  }
});

test('[record-t105] every error class of the package keeps the store, collection, table, index and key fields out of an answer', () => {
  const params = {
    connection: 'main',
    driver: 'memory',
    database: 'shop',
    collection: 'people',
    table: 'people',
    index: 'unique_email',
    constraint: 'uq_email',
    fields: ['email'],
    key: 'b',
    op: 'insert',
  };
  for (const cls of [
    RecordConflictError,
    StoreAbortedError,
    StoreChangedError,
    StoreExistsError,
    StoreFailedError,
    StoreMissingError,
    StoreRegexLimitError,
    StoreUnavailableError,
  ]) {
    const error = new cls(params);
    assert.deepEqual(error.toPublicJSON().params, { key: 'b', op: 'insert' }, cls.name);
    assert.equal(error.params['collection'], 'people', cls.name);
    assert.equal(error.params['constraint'], 'uq_email', cls.name);
  }
});

test('[record-t116] a selected path that is no field of the record gives nothing, never an inherited member', () => {
  const value = JSON.parse('{"n":1,"a":{"b":2},"__proto__":{"x":3}}') as StoreValue;
  assert.deepEqual(
    storeMatcher.project(value, ['constructor', 'a.toString', '__proto__.x', 'a.b', 'n']),
    { n: 1, a: { b: 2 } },
  );
  assert.equal(({} as Record<string, unknown>)['x'], undefined);
});
