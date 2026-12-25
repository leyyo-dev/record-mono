import { afterAll, beforeAll, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, SchemaConfig } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  RecordCollection,
  RecordConflictError,
  recordStores,
  storeMatcher,
  type StoreAfter,
  type StoreTransaction,
  type RecordCollectionOptions,
  type RecordStore,
  type StoreValue,
} from '@leyyo/record';

// Creating and removing the place of a run on a real server takes long (a scope, a database).
const SETUP_MS = 120_000;

/** The store of a run, attached under its name and connected, and how to remove its place. */
export interface RecordCollectionSuiteTarget {
  readonly store: RecordStore;
  readonly dispose?: () => Promise<void>;
}

/** Opens a store in a place of its own whose name is unique per call. */
export type RecordCollectionSuiteFactory = (name: string) => Promise<RecordCollectionSuiteTarget>;

/** A record of the suite. */
interface Job extends StoreValue {
  state: string;
  n: number;
  dueAt?: number;
  claim?: string;
  claimUntil?: number | null;
  expiresAt?: number;
}

/**
 * The behaviour of the record layer every record store must have (writes by revision, queries on
 * indexes, TTL, claims, the clock): `recordCollectionSuite(async (name) => ({ store, dispose }))`. The
 * suite makes its tables in the store (`ensure`), named with the default prefix, and closes the
 * store at the end, after `dispose`.
 */
export function recordCollectionSuite(create: RecordCollectionSuiteFactory): void {
  let target: RecordCollectionSuiteTarget | undefined;

  const define = async (
    name: string,
    options: Partial<RecordCollectionOptions> = {},
  ): Promise<RecordCollection<Job>> => {
    const records = RecordCollection.define<Job>({
      namespace: 'suite',
      name,
      store: target?.store.name ?? '',
      indexes: [{ name: 'state', fields: ['state'] }],
      clockRefreshMs: 0,
      ...options,
    });
    // Made first, so the start's check of the table finds it.
    await records.ensure();
    await records.start();
    return records;
  };
  const claims = { due: 'dueAt', token: 'claim', until: 'claimUntil' } as const;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  beforeAll(async () => {
    // The table prefix is read from the config; outside a lifecycle the suite loads it.
    if (!config.isLoaded) {
      config.load({ sources: [testTool.source({})] });
    }
    target = await create(`records_${String(process.pid)}_${String(Date.now() % 1_000_000)}`);
  }, SETUP_MS);

  afterAll(async () => {
    try {
      await target?.dispose?.();
    } finally {
      await target?.store.close();
      recordStores.$testReset();
    }
  }, SETUP_MS);

  describe('record layer', () => {
    test('[entity-t695] inserts once under the prefixed table and returns the record that is there', async () => {
      const records = await define('basic');
      assert.equal(records.table, 'leyyo_suite_basic');
      assert.equal(records.collection.name, 'leyyo_suite_basic');
      const first = await records.insertIfAbsent('a', { state: 'new', n: 1 });
      assert.equal(first.isInserted, true);
      assert.ok(first.record.revision !== '');
      const second = await records.insertIfAbsent('a', { state: 'other', n: 2 });
      assert.equal(second.isInserted, false);
      assert.equal(second.record.value.n, 1);
      assert.equal(second.record.revision, first.record.revision);
      assert.equal((await records.get('a'))?.value.state, 'new');
      assert.equal(await records.get('missing'), undefined);
    });

    test('[entity-t696] updates and removes by revision; a stale or missing one is a RecordConflictError', async () => {
      const records = await define('revisions');
      const { record } = await records.insertIfAbsent('a', { state: 'new', n: 1 });
      const updated = await records.update('a', { state: 'done', n: 2 }, record.revision);
      assert.notEqual(updated.revision, record.revision);
      await assert.rejects(
        records.update('a', { state: 'lost', n: 3 }, record.revision),
        RecordConflictError,
      );
      await assert.rejects(records.remove('a', record.revision), RecordConflictError);
      await records.remove('a', updated.revision);
      assert.equal(await records.get('a'), undefined);
      await assert.rejects(records.remove('a', updated.revision), RecordConflictError);
      await assert.rejects(
        records.update('a', { state: 'x', n: 0 }, updated.revision),
        RecordConflictError,
      );
    });

    test('[entity-t801] upserts a missing and a present record, and modify inserts, changes and removes', async () => {
      const records = await define('upserts');
      const first = await records.upsert('a', { state: 'new', n: 1 });
      const second = await records.upsert('a', { state: 'done', n: 2 });
      assert.notEqual(second.revision, first.revision);
      assert.equal((await records.get('a'))?.value.n, 2);
      assert.equal(await records.modify('b', () => undefined), undefined);
      const made = await records.modify('b', (v) => ({ state: 'new', n: (v?.n ?? 0) + 1 }));
      assert.equal(made.value.n, 1);
      await records.modify('b', (v) => ({ state: 'new', n: (v?.n ?? 0) + 1 }));
      assert.equal((await records.get('b'))?.value.n, 2);
      assert.equal(await records.modify('b', () => undefined), undefined);
      assert.equal(await records.get('b'), undefined);
    });

    test(
      '[entity-t802] modifies at once from many writers without losing a change',
      async () => {
        const records = await define('counter');
        const writers = 5;
        const rounds = 4;
        await Promise.all(
          Array.from({ length: writers }, async () => {
            for (let round = 0; round < rounds; round++) {
              await records.modify('c', (v) => ({ state: 'count', n: (v?.n ?? 0) + 1 }));
            }
          }),
        );
        assert.equal((await records.get('c'))?.value.n, writers * rounds);
      },
      SETUP_MS,
    );

    test('[entity-t805] a transaction writes two collections together, or neither when its work fails', async () => {
      const jobs = await define('tx_jobs');
      const marks = await define('tx_marks');
      const store = recordStores.get(target?.store.name);
      if (!store.capabilities.hasTransactions) {
        const error = await testTool.rejectionOf(() => jobs.transaction(() => Promise.resolve()));
        assert.ok(error instanceof DeveloperError);
        assert.equal(error.message.includes('no transactions'), true);
        return;
      }
      await store.transaction(async (tx) => {
        await jobs.join(tx).upsert('a', { state: 'new', n: 1 });
        await marks.join(tx).upsert('a', { state: 'seen', n: 1 });
      });
      assert.equal((await jobs.get('a'))?.value.n, 1);
      assert.equal((await marks.get('a'))?.value.state, 'seen');
      const failure = new DeveloperError('suite.work-failed', 'the work failed');
      const thrown = await testTool.rejectionOf(() =>
        store.transaction(async (tx) => {
          await jobs.join(tx).modify('a', (v) => ({ state: 'new', n: (v?.n ?? 0) + 1 }));
          await marks.join(tx).insertIfAbsent('b', { state: 'seen', n: 2 });
          throw failure;
        }),
      );
      assert.equal(thrown, failure);
      assert.equal((await jobs.get('a'))?.value.n, 1);
      assert.equal(await marks.get('b'), undefined);
    });

    test('[entity-t806] the view of a transaction reads its own writes and refuses a stale revision', async () => {
      const records = await define('tx_view');
      if (!recordStores.get(target?.store.name).capabilities.hasTransactions) {
        return;
      }
      const first = await records.upsert('a', { state: 'new', n: 1 });
      const seen = await records.transaction(async (view) => {
        const kept = await view.insertIfAbsent('a', { state: 'other', n: 9 });
        assert.equal(kept.isInserted, false);
        assert.equal(kept.value.n, 1);
        assert.equal((await view.insertIfAbsent('b', { state: 'new', n: 2 })).isInserted, true);
        assert.equal((await view.get('b'))?.value.n, 2);
        await view.update('a', { state: 'done', n: 3 }, first.revision);
        assert.equal(await view.modify('b', () => undefined), undefined);
        return (await view.get('a'))?.value.n;
      });
      assert.equal(seen, 3);
      assert.equal(await records.get('b'), undefined);
      const stale = await testTool.rejectionOf(() =>
        records.transaction(async (view) => {
          await view.upsert('c', { state: 'new', n: 4 });
          await view.update('a', { state: 'late', n: 5 }, first.revision);
        }),
      );
      assert.ok(stale instanceof RecordConflictError);
      assert.equal(await records.get('c'), undefined);
      assert.equal((await records.get('a'))?.value.n, 3);
      const gone = await testTool.rejectionOf(() =>
        records.transaction((view) => view.remove('missing')),
      );
      assert.ok(gone instanceof RecordConflictError);
    });

    test('[record-t9] insertMany inserts each absent key once, in order; on a store with transactions all or none', async () => {
      const records = await define('many');
      assert.deepEqual(await records.insertMany([]), []);
      await records.upsert('b', { state: 'old', n: 0 });
      const out = await records.insertMany([
        { key: 'a', value: { state: 'new', n: 1 } },
        { key: 'b', value: { state: 'new', n: 2 } },
        { key: 'a', value: { state: 'new', n: 3 } },
        { key: 'c', value: { state: 'new', n: 4 } },
      ]);
      assert.deepEqual(
        out.map((i) => [i.isInserted, i.value.n]),
        [
          [true, 1],
          [false, 0],
          [false, 1],
          [true, 4],
        ],
      );
      assert.equal((await records.get('a'))?.value.n, 1);
      assert.equal((await records.get('c'))?.value.n, 4);
      const store = recordStores.get(target?.store.name);
      if (!store.capabilities.hasTransactions) {
        return;
      }
      const failure = new DeveloperError('suite.work-failed', 'the work failed');
      const thrown = await testTool.rejectionOf(() =>
        records.transaction(async (view) => {
          await view.insertMany([{ key: 'd', value: { state: 'new', n: 5 } }]);
          throw failure;
        }),
      );
      assert.equal(thrown, failure);
      assert.equal(await records.get('d'), undefined);
    });

    test('[entity-t807] a collection joins only a transaction of its own store', async () => {
      const records = await define('tx_foreign');
      const made: StoreTransaction = {
        get: () => Promise.resolve(undefined),
        insert: () => Promise.resolve(),
        replace: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        afterCommit: () => undefined,
      };
      const error = testTool.codeOf(() => {
        records.join(made);
      });
      assert.equal(error, 'leyyo.record.foreign-transaction');
    });

    test('[record-t2] a transaction view cannot read or write after commit or rollback', async () => {
      const records = await define('tx_closed');
      if (!recordStores.get(target?.store.name).capabilities.hasTransactions) {
        return;
      }
      const committed = await records.transaction((view) => Promise.resolve(view));
      let rolledBack: typeof committed | undefined;
      const failure = new Error('rollback');
      await assert.rejects(
        records.transaction(async (view) => {
          rolledBack = view;
          await view.upsert('rolled-back', { state: 'discarded', n: 1 });
          throw failure;
        }),
        (error: unknown) => error === failure,
      );
      assert.ok(rolledBack);
      for (const view of [committed, rolledBack]) {
        await assert.rejects(view.get('rolled-back'), {
          code: 'leyyo.record.store.closed-transaction',
        });
        await assert.rejects(view.upsert('late', { state: 'late', n: 1 }), {
          code: 'leyyo.record.store.closed-transaction',
        });
      }
      assert.equal(await records.get('late'), undefined);
      assert.equal(await records.get('rolled-back'), undefined);
    });

    test('[entity-t808] an expired record reads as missing in a transaction and gives way to an insert', async () => {
      const records = await define('tx_ttl', { ttl: 'expiresAt' });
      if (!recordStores.get(target?.store.name).capabilities.hasTransactions) {
        return;
      }
      const now = await records.now();
      await records.insertIfAbsent('old', { state: 'x', n: 1, expiresAt: now - 1_000 });
      await records.transaction(async (view) => {
        assert.equal(await view.get('old'), undefined);
        const made = await view.insertIfAbsent('old', {
          state: 'y',
          n: 2,
          expiresAt: now + 600_000,
        });
        assert.equal(made.isInserted, true);
      });
      assert.equal((await records.get('old'))?.value.n, 2);
    });

    test('[entity-t697] finds by indexed fields within a limit', async () => {
      const records = await define('queries');
      for (let n = 1; n <= 5; n++) {
        await records.insertIfAbsent(`k${String(n)}`, { state: n % 2 === 0 ? 'even' : 'odd', n });
      }
      const odd = await records.find({
        where: [{ path: 'state', op: 'eq', values: ['odd'] }],
        limit: 2,
      });
      assert.equal(odd.length, 2);
      assert.ok(odd.every((r) => r.value.state === 'odd'));
      const even = await records.find({
        where: [{ path: 'state', op: 'eq', values: ['even'] }],
        limit: 10,
      });
      assert.deepEqual(even.map((r) => r.key).sort(), ['k2', 'k4']);
    });

    test('[entity-t741] pages with an offset and a count, without the expired records, and reads only the selected fields', async () => {
      const records = await define('pages', {
        ttl: 'expiresAt',
        indexes: [{ name: 'state', fields: ['state', 'n'] }],
      });
      const now = await records.now();
      for (let n = 1; n <= 7; n++) {
        await records.insertIfAbsent(`k${String(n)}`, { state: 'x', n, expiresAt: now + 600_000 });
      }
      await records.insertIfAbsent('old', { state: 'x', n: 0, expiresAt: now - 1_000 });
      await records.insertIfAbsent('other', { state: 'y', n: 9 });
      const where = [{ path: 'state', op: 'eq' as const, values: ['x'] }];
      const page = await records.find({
        where,
        orderBy: [{ path: 'n', direction: 'desc' }],
        limit: 3,
        offset: 2,
      });
      assert.deepEqual(
        page.map((r) => r.key),
        ['k5', 'k4', 'k3'],
      );
      const last = await records.find({
        where,
        orderBy: [{ path: 'n', direction: 'desc' }],
        limit: 3,
        offset: 6,
      });
      assert.deepEqual(
        last.map((r) => r.key),
        ['k1'],
      );
      assert.equal(await records.count(where), 7);
      assert.equal(await records.count(), 8);
      const selected = await records.find({ where, limit: 10, select: ['n'] });
      assert.equal(selected.length, 7);
      assert.ok(
        // A selected record holds only the selected fields, whatever its type says.
        selected.every((r) => typeof r.value.n === 'number' && !('state' in r.value)),
      );
      assert.deepEqual(selected.map((r) => r.value.n).sort(), [1, 2, 3, 4, 5, 6, 7]);
      // The revision comes with the selected fields, so the record can be written by it.
      const one = selected.find((r) => r.key === 'k1');
      assert.ok(one !== undefined && one.revision !== '');
      await records.remove('k1', one.revision);
      assert.equal(await records.count(where), 6);
      await assert.rejects(records.find({ where, limit: 1, offset: -1 }), DeveloperError);
      await assert.rejects(
        records.count([{ path: 'claim', op: 'eq', values: ['a'] }]),
        DeveloperError,
      );
    });

    test('[record-t66] pages of an ordered find hold every record once when the order values are equal', async () => {
      const records = await define('ties', {
        indexes: [{ name: 'state', fields: ['state', 'n'] }],
      });
      const keys = Array.from({ length: 24 }, (_v, i) => `k${String(i).padStart(2, '0')}`);
      for (const [i] of keys.entries()) {
        // Written in no order of the keys; all of one state, and of two values of n.
        const key = keys[(i * 5 + 2) % keys.length] ?? '';
        await records.insertIfAbsent(key, { state: 'x', n: Number(key.slice(1)) % 2 });
      }
      const where = [{ path: 'state', op: 'eq' as const, values: ['x'] }];
      const found: string[] = [];
      for (let offset = 0; offset < keys.length + 5; offset += 5) {
        const page = await records.find({
          where,
          orderBy: [{ path: 'n', direction: 'asc' }],
          limit: 5,
          offset,
        });
        found.push(...page.map((r) => r.key));
      }
      assert.deepEqual([...found].sort(), keys);
      assert.deepEqual(found, [
        ...keys.filter((_k, i) => i % 2 === 0),
        ...keys.filter((_k, i) => i % 2 === 1),
      ]);
    });

    test('[record-t64] a loop by after reads a set that shrinks while it is read: every record once, the expired ones never, an offset with it refused', async () => {
      const records = await define('sought', {
        ttl: 'expiresAt',
        indexes: [{ name: 'state', fields: ['state', 'n'] }],
      });
      const now = await records.now();
      const keys = Array.from({ length: 12 }, (_v, i) => `k${String(i).padStart(2, '0')}`);
      for (const key of keys) {
        // Two values of n, so every page ends among equal order values.
        await records.insertIfAbsent(key, { state: 'x', n: Number(key.slice(1)) % 2 });
      }
      await records.insertIfAbsent('old', { state: 'x', n: 0, expiresAt: now - 1_000 });
      await records.insertIfAbsent('other', { state: 'y', n: 0 });
      const where = [{ path: 'state', op: 'eq' as const, values: ['x'] }];
      const orderBy = [{ path: 'n', direction: 'asc' as const }];
      const read: string[] = [];
      let after: StoreAfter | undefined;
      // Never more records than there are: a loop that repeated one would end here.
      while (read.length <= keys.length) {
        const page = await records.find({
          where,
          orderBy,
          limit: 5,
          ...(after === undefined ? {} : { after }),
        });
        const last = page.at(-1);
        if (last === undefined) {
          break;
        }
        read.push(...page.map((r) => r.key));
        after = storeMatcher.position(last, orderBy);
        // What the loop does with a page: its records leave the set (the last one too).
        for (const record of page) {
          await records.remove(record.key, record.revision);
        }
      }
      assert.deepEqual(read, [
        ...keys.filter((_k, i) => i % 2 === 0),
        ...keys.filter((_k, i) => i % 2 === 1),
      ]);
      assert.equal(await records.count(where), 0);
      await assert.rejects(
        records.find({ where, orderBy, limit: 5, offset: 5, after: { values: [0], key: 'k00' } }),
        DeveloperError,
      );
      await assert.rejects(
        records.find({ where, limit: 5, after: { values: [], key: 'k00' } }),
        DeveloperError,
      );
    });

    test('[entity-t742] claims and expires at a time the caller gives, and removes a record without its revision', async () => {
      const records = await define('given', {
        claims,
        indexes: [
          { name: 'state', fields: ['state'] },
          { name: 'n', fields: ['n'] },
        ],
      });
      const now = await records.now();
      await records.insertIfAbsent('due', { state: 'ready', n: 20, dueAt: now + 60_000 });
      assert.deepEqual(await records.claimDue({ limit: 5, leaseMs: 1_000, token: 'a' }), []);
      // A caller whose round runs at a later time claims what is due then.
      const at = now + 120_000;
      const claimed = await records.claimDue({ limit: 5, leaseMs: 30_000, token: 'b', now: at });
      assert.deepEqual(
        claimed.map((r) => r.key),
        ['due'],
      );
      assert.equal(claimed[0]?.value.claimUntil, at + 30_000);
      // Expiry on an indexed field that is no TTL, at the caller's time.
      await records.insertIfAbsent('n5', { state: 'old', n: 5 });
      await records.insertIfAbsent('n9', { state: 'old', n: 9 });
      const removed = await records.expire({ field: 'n', now: 5 });
      assert.ok(removed === -1 || removed === 1, `removed ${String(removed)}`);
      assert.equal(await records.get('n5'), undefined);
      assert.equal((await records.get('n9'))?.value.n, 9);
      await assert.rejects(records.expire({ field: 'claim' }), DeveloperError);
      await assert.rejects(records.expire(), DeveloperError);
      // Removed as it is: any revision goes; a missing record is a conflict.
      await records.update(
        'n9',
        { state: 'old', n: 10 },
        (await records.get('n9'))?.revision ?? '',
      );
      await records.remove('n9');
      assert.equal(await records.get('n9'), undefined);
      await assert.rejects(records.remove('n9'), RecordConflictError);
    });

    test('[entity-t698] an expired record reads as missing, gives way to an insert and is removed by expire', async () => {
      const records = await define('ttl', { ttl: 'expiresAt' });
      const now = await records.now();
      await records.insertIfAbsent('old', { state: 'x', n: 1, expiresAt: now - 1_000 });
      await records.insertIfAbsent('gone', { state: 'x', n: 2, expiresAt: now - 1_000 });
      await records.insertIfAbsent('live', { state: 'x', n: 3, expiresAt: now + 600_000 });
      assert.equal(await records.get('old'), undefined);
      const found = await records.find({
        where: [{ path: 'state', op: 'eq', values: ['x'] }],
        limit: 10,
      });
      assert.deepEqual(found.map((r) => r.key).sort(), ['live']);
      const again = await records.insertIfAbsent('old', {
        state: 'y',
        n: 4,
        expiresAt: now + 600_000,
      });
      assert.equal(again.isInserted, true);
      const removed = await records.expire();
      assert.ok(removed === -1 || removed === 1, `removed ${String(removed)}`);
      assert.equal(await records.collection.get('gone'), undefined);
      assert.equal((await records.get('live'))?.value.n, 3);
      assert.equal((await records.get('old'))?.value.n, 4);
    });

    test('[entity-t699] claims only due, unclaimed records, the earliest first, and again once the lease ran out', async () => {
      const records = await define('claims', { claims });
      const now = await records.now();
      await records.insertIfAbsent('late', { state: 'ready', n: 1, dueAt: now - 1_000 });
      await records.insertIfAbsent('early', { state: 'ready', n: 2, dueAt: now - 5_000 });
      await records.insertIfAbsent('later', { state: 'ready', n: 3, dueAt: now + 600_000 });
      await records.insertIfAbsent('held', { state: 'other', n: 4, dueAt: now - 5_000 });
      const first = await records.claimDue({
        limit: 1,
        leaseMs: 60_000,
        token: 't1',
        where: [{ path: 'state', op: 'eq', values: ['ready'] }],
      });
      assert.deepEqual(
        first.map((r) => r.key),
        ['early'],
      );
      const claimed = first[0];
      assert.ok(claimed !== undefined);
      assert.equal(claimed.value.claim, 't1');
      assert.ok((claimed.value.claimUntil ?? 0) >= now + 60_000);
      assert.equal((await records.get('early'))?.revision, claimed.revision);
      const rest = await records.claimDue({
        limit: 10,
        leaseMs: 300,
        token: 't2',
        where: [{ path: 'state', op: 'eq', values: ['ready'] }],
      });
      assert.deepEqual(
        rest.map((r) => r.key),
        ['late'],
      );
      // Both ready records are held now.
      const none = await records.claimDue({
        limit: 10,
        leaseMs: 300,
        token: 't3',
        where: [{ path: 'state', op: 'eq', values: ['ready'] }],
      });
      assert.deepEqual(none, []);
      await sleep(600);
      const expired = await records.claimDue({
        limit: 10,
        leaseMs: 60_000,
        token: 't4',
        where: [{ path: 'state', op: 'eq', values: ['ready'] }],
      });
      assert.deepEqual(
        expired.map((r) => r.key),
        ['late'],
      );
      assert.equal(expired[0]?.value.claim, 't4');
    });

    test(
      '[entity-t700] claimers at once never get the same record',
      async () => {
        const records = await define('race', { claims });
        const now = await records.now();
        const total = 24;
        for (let n = 0; n < total; n++) {
          await records.insertIfAbsent(`r${String(n)}`, { state: 'ready', n, dueAt: now - n });
        }
        const seen: string[] = [];
        const claimer = async (token: string): Promise<void> => {
          for (let round = 0; round < 20; round++) {
            const got = await records.claimDue({ limit: 3, leaseMs: 600_000, token });
            if (got.length === 0) {
              return;
            }
            got.forEach((r) => {
              assert.equal(r.value.claim, token);
              seen.push(r.key);
            });
          }
        };
        await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((t) => claimer(t)));
        assert.equal(new Set(seen).size, seen.length, `claimed twice: ${seen.sort().join(',')}`);
        assert.equal(seen.length, total);
      },
      SETUP_MS,
    );

    test('[entity-t732] a start stops on a missing table or index, naming them, and passes once they are made', async () => {
      const records = RecordCollection.define<Job>({
        namespace: 'suite',
        name: 'unmade',
        store: target?.store.name ?? '',
        indexes: [{ name: 'state', fields: ['state'] }],
      });
      // The strict start of staging and production: no table is made at start.
      config.$testSet(SchemaConfig, { onStart: false });
      onTestFinished(() => {
        config.$testSet(SchemaConfig, {});
      });
      // Without the check it starts, as a store does that makes its collections right after.
      await records.start({ shouldCheck: false });
      if ((await records.collection.inspect()) === undefined) {
        // The store cannot tell (a memory collection is made on first use): not checked.
        await records.start();
        assert.equal(await records.collection.inspect(), undefined);
        return;
      }
      const missing = await testTool.rejectionOf(records.start());
      assert.ok(missing instanceof DeveloperError);
      assert.equal(missing.code, 'leyyo.record.missing-collection');
      assert.equal(missing.params['table'], 'leyyo_suite_unmade');
      assert.equal(missing.params['hasCollection'], false);
      assert.match(String(missing.params['fix']), /core\.schema/);
      assert.match(String(missing.params['fix']), /shouldCreateCollections/);
      await records.collection.ensureCollection();
      const indexes = await testTool.rejectionOf(records.start());
      assert.ok(indexes instanceof DeveloperError);
      assert.equal(indexes.params['hasCollection'], true);
      assert.deepEqual(indexes.params['indexes'], ['ix_leyyo_suite_unmade_state']);
      await records.ensure();
      await records.start();
      const state = await records.collection.inspect();
      assert.ok(state?.indexes.includes('ix_leyyo_suite_unmade_state'));
    });

    test('[entity-t701] reads the store clock, close to the process clock and never going back', async () => {
      const records = await define('clock', { ttl: 'expiresAt' });
      const before = Date.now();
      const first = await records.now();
      const second = await records.now();
      assert.ok(Number.isInteger(first));
      assert.ok(Math.abs(first - before) < 120_000, `clock ${String(first)} vs ${String(before)}`);
      // A store that falls back to the server time of a write may round to the second.
      assert.ok(second >= first - 1_000);
      assert.ok(['native', 'fallback'].includes(records.store.recordCapabilities.clock));
    });
  });
}
