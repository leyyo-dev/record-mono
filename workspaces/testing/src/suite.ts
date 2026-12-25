import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError } from '@leyyo/core';
import {
  StoreAbortedError,
  StoreChangedError,
  StoreExistsError,
  StoreMissingError,
  StoreUnavailableError,
  storeMatcher,
  type StoreAfter,
  type StoreCollection,
  type StoreOrder,
  type StoreTransaction,
  type StoreWhere,
} from '@leyyo/record';

// Creating and removing the place of a run on a real server takes long (a scope, a database).
const SETUP_MS = 120_000;

/** The collection of a run, and how to remove its place. */
export interface RecordStoreSuiteTarget {
  readonly collection: StoreCollection;
  readonly dispose?: () => Promise<void>;
  /**
   * Whether a transaction holds every other statement of the process until it ends (SQLite's one
   * connection): nobody else writes while it runs, so the test of writes made meanwhile is skipped.
   */
  readonly isSerialized?: boolean;
  /**
   * Runs the write while the store's driver is made to stop it as its database's abort does (a
   * deadlock, an aborted transaction: the driver's own error, faked at the driver); resolves or
   * rejects as the write does. Left out by a store whose driver cannot be brought to it; the
   * suite then skips the test of the abort.
   */
  readonly abort?: <T>(write: () => Promise<T>) => Promise<T>;
  /**
   * Whether a read in a transaction locks its record until the transaction ends
   * (`SELECT ... FOR UPDATE`): two transactions that read two records in the opposite order wait
   * for each other, and the database stops one of them. The suite then provokes that deadlock.
   */
  readonly isLocking?: boolean;
  /**
   * Whether the key column ignores spaces at the end of a key (SQL Server, a MySQL table made
   * before 2026-12-24): a key that differs only by them is refused as taken. Reads and writes
   * tell the two keys apart on every store.
   */
  readonly hasPaddedKeys?: boolean;
}

/** Opens the store and gives an empty collection whose name is unique per call. */
export type RecordStoreSuiteFactory = (name: string) => Promise<RecordStoreSuiteTarget>;

/**
 * The behaviour every record driver must have:
 * `recordStoreSuite(2, async (name) => ({ collection: ..., dispose: ... }))`. The collection must
 * answer queries (a primary index where the store needs one); the suite closes the store at the
 * end, after `dispose`.
 */
export function recordStoreSuite(_file: number, create: RecordStoreSuiteFactory): void {
  let target: RecordStoreSuiteTarget | undefined;
  let col: StoreCollection;

  const keys = async (...where: StoreWhere[]): Promise<string[]> =>
    (await col.find({ where, isConsistent: true })).map((r) => r.key).sort();

  /**
   * The keys of every page of a query read by `after`, each page from the place of the last
   * record of the one before; `between` runs after each page that is full, with its keys.
   */
  const pagedAfter = async (
    where: readonly StoreWhere[],
    orderBy: readonly StoreOrder[],
    limit: number,
    between?: (page: readonly string[], round: number) => Promise<void>,
  ): Promise<string[]> => {
    const found: string[] = [];
    let after: StoreAfter | undefined;
    // A store that ignored `after` would give the first page for ever.
    for (let round = 0; round < 100; round++) {
      const page = await col.find({
        where,
        orderBy,
        limit,
        ...(after === undefined ? {} : { after }),
        isConsistent: true,
      });
      found.push(...page.map((r) => r.key));
      const last = page.at(-1);
      if (last === undefined || page.length < limit) {
        return found;
      }
      after = storeMatcher.position(last, orderBy);
      await between?.(
        page.map((r) => r.key),
        round,
      );
    }
    assert.fail(`the pages by after never ended: ${found.slice(0, 20).join(', ')}`);
  };

  beforeAll(async () => {
    target = await create(`suite_${String(process.pid)}_${String(Date.now())}`);
    col = target.collection;
  }, SETUP_MS);

  afterAll(async () => {
    if (target === undefined) {
      return;
    }
    await target.dispose?.();
    await col.store.close();
  }, SETUP_MS);

  describe(`keys and values`, () => {
    test(`[entity-t83] inserts, reads and checks a record`, async () => {
      const cas = await col.insert('k1', { a: 1, nested: { b: 'x' } });
      assert.equal(typeof cas, 'string');
      const found = await col.get('k1');
      testMatch.same(found?.value, { a: 1, nested: { b: 'x' } });
      assert.equal(found?.cas, cas);
      assert.equal(await col.exists('k1'), true);
      assert.equal(await col.get('nope'), undefined);
      assert.equal(await col.exists('nope'), false);
    });

    test(`[entity-t84] refuses a second insert of a key`, async () => {
      await assert.rejects(col.insert('k1', { a: 2 }), StoreExistsError);
    });

    test(`[entity-t85] reads many records in their order`, async () => {
      await col.insert('k2', { a: 2 });
      const found = await col.getMany(['k2', 'nope', 'k1']);
      testMatch.same(
        found.map((r) => r?.key),
        ['k2', undefined, 'k1'],
      );
    });

    test(`[entity-t86] replaces with the current CAS and refuses a stale one`, async () => {
      const read = await col.get('k2');
      const cas = await col.replace('k2', { a: 3 }, { cas: read?.cas ?? '' });
      testMatch.same((await col.get('k2'))?.value, { a: 3 });
      await assert.rejects(
        col.replace('k2', { a: 4 }, { cas: read?.cas ?? '' }),
        StoreChangedError,
      );
      await col.replace('k2', { a: 5 }, { cas: cas ?? '' });
      await assert.rejects(col.replace('nope', { a: 1 }), StoreMissingError);
    });

    test(`[entity-t87] upserts a new and an existing record`, async () => {
      await col.upsert('k3', { a: 1 });
      await col.upsert('k3', { a: 2 });
      testMatch.same((await col.get('k3'))?.value, { a: 2 });
    });

    test(`[entity-t88] patches fields; removing a missing one is fine`, async () => {
      await col.patch('k1', { set: { 'nested.c': true, d: [1] }, unset: ['a', 'gone', 'x.y'] });
      testMatch.same((await col.get('k1'))?.value, { nested: { b: 'x', c: true }, d: [1] });
      await assert.rejects(col.patch('nope', { set: { a: 1 } }), StoreMissingError);
      await assert.rejects(col.patch('k1', { set: { a: 1 } }, { cas: '1' }), StoreChangedError);
    });

    test(`[entity-t89] removes a record; a missing one is refused`, async () => {
      await col.remove('k3');
      assert.equal(await col.exists('k3'), false);
      await assert.rejects(col.remove('k3'), StoreMissingError);
    });

    test(`[record-t106] a key with a space at its end is another key: it reads, replaces and removes no record of the key without it`, async () => {
      await col.insert('space:a', { n: 1 });
      assert.equal(await col.get('space:a '), undefined);
      assert.equal(await col.exists('space:a '), false);
      assert.deepEqual(await col.getMany(['space:a ']), [undefined]);
      await assert.rejects(col.replace('space:a ', { n: 2 }), StoreMissingError);
      await assert.rejects(col.remove('space:a '), StoreMissingError);
      assert.deepEqual((await col.get('space:a'))?.value, { n: 1 });
      if (target?.hasPaddedKeys === true) {
        await assert.rejects(col.insert('space:a ', { n: 2 }), StoreExistsError);
      } else {
        await col.insert('space:a ', { n: 2 });
        assert.deepEqual((await col.get('space:a '))?.value, { n: 2 });
        await col.remove('space:a ');
      }
      await col.remove('space:a');
      await col.insert('space:b ', { n: 3 });
      assert.equal(await col.get('space:b'), undefined);
      await assert.rejects(col.remove('space:b'), StoreMissingError);
      await col.remove('space:b ');
    });

    test(`[entity-t90] counts up a counter from its start`, async () => {
      assert.equal(await col.increment('ctr', { initial: 100 }), 100);
      assert.equal(await col.increment('ctr'), 101);
      assert.equal(await col.increment('ctr', { delta: 5 }), 106);
    });
  });

  describe(`queries`, () => {
    beforeAll(async () => {
      await col.upsert('q:a', {
        t: 'q',
        n: 1,
        s: 'apple',
        b: true,
        tags: ['x', 'y'],
        o: { k: 1 },
        z: null,
      });
      await col.upsert('q:b', { t: 'q', n: 2, s: 'banana', b: false, tags: [], o: {} });
      await col.upsert('q:c', { t: 'q', n: 3, s: 'cherry', tags: ['y'] });
      await col.upsert('q:d', { t: 'q', n: '4', s: 'a*b?c' });
    });

    const q = { path: 't', op: 'eq', values: ['q'] } as const;

    test(`[entity-t91] null, undefined and booleans`, async () => {
      testMatch.same(await keys(q, { path: 'z', op: 'null' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'not-null' }), ['q:a', 'q:b']);
      testMatch.same(await keys(q, { path: 'b', op: 'undefined' }), ['q:c', 'q:d']);
      testMatch.same(await keys(q, { path: 'z', op: 'not-undefined' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'true' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'false' }), ['q:b']);
    });

    test(`[entity-t92] equality skips missing fields, also for not-eq`, async () => {
      testMatch.same(await keys(q, { path: 'n', op: 'eq', values: [2] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'b', op: 'not-eq', values: [true] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'n', op: 'not-eq', values: [2] }), [
        'q:a',
        'q:c',
        'q:d',
      ]);
    });

    test(`[entity-t93] comparisons match only the value's type`, async () => {
      testMatch.same(await keys(q, { path: 'n', op: 'gt', values: [1] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'gte', values: [2] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'lt', values: [2] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'n', op: 'lte', values: [2] }), ['q:a', 'q:b']);
      testMatch.same(await keys(q, { path: 'n', op: 'between', values: [2, 3] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'not-between', values: [2, 3] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'n', op: 'gte', values: ['0'] }), ['q:d']);
    });

    test(`[entity-t94] string operators`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['b'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'not-starts', values: ['b'] }), [
        'q:a',
        'q:c',
        'q:d',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'ends', values: ['rry'] }), ['q:c']);
      testMatch.same(await keys(q, { path: 's', op: 'not-ends', values: ['e'] }), [
        'q:b',
        'q:c',
        'q:d',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'contains', values: ['an'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'not-contains', values: ['a'] }), ['q:c']);
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['a*'] }), ['q:d']);
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['a_'] }), []);
    });

    test(`[entity-t95] patterns: wildcards over the whole string, or a regular expression`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'matches', values: ['b*a'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'matches', values: ['?pple'] }), ['q:a']);
      // A regular expression only where the repository allows it (`@Filterable({ isRegex: true })`).
      testMatch.same(
        await keys(q, { path: 's', op: 'matches', values: ['/err/'], isRegexAllowed: true }),
        ['q:c'],
      );
      testMatch.same(await keys(q, { path: 's', op: 'not-matches', values: ['*a*'] }), ['q:c']);
    });

    test(`[entity-t96] lists of values`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'in', values: ['apple', 'cherry'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'not-in', values: ['apple', 'cherry'] }), [
        'q:b',
        'q:d',
      ]);
    });

    test(`[entity-t97] arrays and objects`, async () => {
      testMatch.same(await keys(q, { path: 'tags', op: 'empty-array' }), ['q:b']);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-empty-array' }), ['q:a', 'q:c']);
      testMatch.same(await keys(q, { path: 'tags', op: 'includes', values: ['x', 'y'] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-includes', values: ['x', 'y'] }), [
        'q:b',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'intersects', values: ['y', 'w'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-intersects', values: ['x'] }), [
        'q:b',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'o', op: 'exists', values: ['k'] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'o', op: 'not-exists', values: ['k'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'o.k', op: 'eq', values: [1] }), ['q:a']);
    });

    test(`[entity-t98] orders, pages and counts`, async () => {
      const found = await col.find({
        where: [q, { path: 'n', op: 'gte', values: [1] }],
        orderBy: [{ path: 'n', direction: 'desc' }],
        limit: 2,
        offset: 1,
        isConsistent: true,
      });
      testMatch.same(
        found.map((r) => r.key),
        ['q:b', 'q:a'],
      );
      assert.equal(await col.count([q], { isConsistent: true }), 4);
      assert.equal(
        await col.count([q, { path: 'b', op: 'not-undefined' }], { isConsistent: true }),
        2,
      );
    });

    test(`[record-t61] pages of records with equal order values hold every record once, ties by key in the direction of the order, also without a window`, async () => {
      // Written in no order of the keys, so the place of a tie is not the place of its write.
      const ids = Array.from({ length: 30 }, (_v, i) => `tie:${String(i).padStart(2, '0')}`);
      const shuffled = ids.map((_id, i) => ids[(i * 7 + 3) % ids.length] ?? '');
      for (const id of shuffled) {
        // Two ranks of fifteen records each: every page is cut inside a run of equal values.
        await col.upsert(id, { t: 'tie', rank: Number(id.slice(4)) % 2, pad: 'x'.repeat(200) });
      }
      const where = [{ path: 't', op: 'eq', values: ['tie'] }] as const;
      const paged = async (direction: 'asc' | 'desc', limit: number): Promise<string[]> => {
        const found: string[] = [];
        for (let offset = 0; offset < ids.length + limit; offset += limit) {
          const page = await col.find({
            where,
            orderBy: [{ path: 'rank', direction }],
            limit,
            offset,
            isConsistent: true,
          });
          found.push(...page.map((r) => r.key));
        }
        return found;
      };
      const even = ids.filter((_id, i) => i % 2 === 0);
      const odd = ids.filter((_id, i) => i % 2 === 1);
      // The key runs in the direction of the last order term, so a descending order is the
      // ascending one reversed.
      const ascending = [...even, ...odd];
      const descending = [...ascending].reverse();
      for (const limit of [4, 7]) {
        const asc = await paged('asc', limit);
        // Every record once: none skipped, none repeated.
        testMatch.same([...asc].sort(), ids);
        // The key is the last order term.
        testMatch.same(asc, ascending);
        const desc = await paged('desc', limit);
        testMatch.same([...desc].sort(), ids);
        testMatch.same(desc, descending);
      }
      // Without a window too: the key ends every order, so ties never come as they were written.
      for (const direction of ['asc', 'desc'] as const) {
        const all = (
          await col.find({
            where,
            orderBy: [{ path: 'rank', direction }],
            isConsistent: true,
          })
        ).map((r) => r.key);
        testMatch.same(all, direction === 'asc' ? ascending : descending);
      }
    });

    test(`[record-t73] pages by after hold every record once in the order of the query: over ties, mixed directions, missing and null values`, async () => {
      // In the order of `g` ascending (missing, null, the numbers), ties by key. One type per
      // field: how values of different types sort among each other is the store's own.
      const g = [undefined, undefined, null, null, 1, 1, 1, 2, 2, 3, 3, 4];
      const s = ['x', 'y', 'y', 'x', undefined, 'x', 'y', null, 'x', 'y', 'x', 'x'];
      const ids = g.map((_v, i) => `ks:${String(i).padStart(2, '0')}`);
      // Written in no order of the keys.
      for (const i of ids.map((_id, n) => (n * 5 + 2) % ids.length)) {
        await col.upsert(ids[i] ?? '', {
          t: 'ks',
          ...(g[i] === undefined ? {} : { g: g[i] }),
          ...(s[i] === undefined ? {} : { s: s[i] }),
        });
      }
      const where = [{ path: 't', op: 'eq', values: ['ks'] }] as const;
      const orders: StoreOrder[][] = [
        [{ path: 'g', direction: 'asc' }],
        [{ path: 'g', direction: 'desc' }],
        [
          { path: 'g', direction: 'asc' },
          { path: 's', direction: 'desc' },
        ],
        [
          { path: 'g', direction: 'desc' },
          { path: 's', direction: 'asc' },
        ],
        [
          { path: 's', direction: 'desc' },
          { path: 'g', direction: 'asc' },
        ],
      ];
      for (const orderBy of orders) {
        const whole = (await col.find({ where, orderBy, isConsistent: true })).map((r) => r.key);
        testMatch.same([...whole].sort(), ids);
        for (const limit of [1, 5]) {
          // The pages, one after the other, are the whole read: none skipped, none repeated.
          testMatch.same(await pagedAfter(where, orderBy, limit), whole);
        }
      }
      // The order itself: a missing value first, the key last, ascending.
      testMatch.same(await pagedAfter(where, orders[0] ?? [], 5), ids);
      // The last place of all has nothing after it.
      const [asc = []] = orders;
      const all = await col.find({ where, orderBy: asc, isConsistent: true });
      const last = all.at(-1);
      assert.ok(last !== undefined);
      testMatch.same(
        await col.find({
          where,
          orderBy: asc,
          after: storeMatcher.position(last, asc),
          isConsistent: true,
        }),
        [],
      );
      // Without a limit: every record after the place. With a select: only its paths come, the
      // order values place the records all the same.
      const third = all[2];
      assert.ok(third !== undefined);
      const rest = await col.find({
        where,
        orderBy: asc,
        after: storeMatcher.position(third, asc),
        select: ['s'],
        isConsistent: true,
      });
      testMatch.same(
        rest.map((r) => r.key),
        ids.slice(3),
      );
      testMatch.same(
        rest.map((r) => r.value),
        s.slice(3).map((v) => (v === undefined ? {} : { s: v })),
      );
    });

    test(`[record-t74] a record that leaves an earlier page, or the record of the place itself, moves no page by after: nothing skipped, nothing repeated`, async () => {
      const ids = Array.from({ length: 14 }, (_v, i) => `kl:${String(i).padStart(2, '0')}`);
      for (const i of ids.map((_id, n) => (n * 3 + 1) % ids.length)) {
        // Two order values of seven records each: every page is cut inside a run of equal ones.
        await col.upsert(ids[i] ?? '', { t: 'kl', rank: i < 7 ? 1 : 2 });
      }
      const where = [{ path: 't', op: 'eq', values: ['kl'] }] as const;
      const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
      const found = await pagedAfter(where, orderBy, 4, async (page, round) => {
        if (round === 0) {
          // The first record read is removed, and the second leaves the conditions.
          await col.remove(page[0] ?? '');
          await col.upsert(page[1] ?? '', { t: 'gone', rank: 1 });
        }
        if (round === 1) {
          // The record of the place itself is removed: the next page still starts behind it.
          await col.remove(page.at(-1) ?? '');
        }
        if (round === 2) {
          // A record written before the place is not read; one behind it is.
          await col.upsert('kl:00a', { t: 'kl', rank: 1 });
          await col.upsert('kl:99', { t: 'kl', rank: 2 });
        }
      });
      // Every record of the start once, in order, and the one written behind the place.
      testMatch.same(found, [...ids, 'kl:99']);
      // By offset the same loop skips records: the ones that left moved the others up.
      const byOffset: string[] = [];
      for (let offset = 0; offset < 20; offset += 4) {
        const page = await col.find({ where, orderBy, limit: 4, offset, isConsistent: true });
        byOffset.push(...page.map((r) => r.key));
        if (offset === 0) {
          await col.remove(page[0]?.key ?? '');
        }
      }
      assert.ok(!byOffset.includes('kl:05'), byOffset.join(', '));
    });

    test(`[record-t86] a page by after never holds the record of its place, in an ascending and a descending order; a store whose find ignores after is refused`, async () => {
      // The records of record-t74 that are left, in runs of equal order values.
      const where = [{ path: 't', op: 'eq', values: ['kl'] }] as const;
      for (const direction of ['asc', 'desc'] as const) {
        const orderBy = [{ path: 'rank', direction }] as const;
        const first = await col.find({ where, orderBy, limit: 3, isConsistent: true });
        const last = first.at(-1);
        assert.ok(last !== undefined);
        const after = storeMatcher.position(last, orderBy);
        // A store that reads no `after` answers the first page again: the base refuses it with
        // the developer error `leyyo.record.store.ignored-after`, which fails here by its name.
        const second = await col.find({ where, orderBy, limit: 3, after, isConsistent: true });
        assert.equal(second.length, 3);
        const read = new Set(first.map((r) => r.key));
        testMatch.same(
          second.filter((r) => read.has(r.key)),
          [],
        );
        // The two pages are the start of the whole read.
        const whole = await col.find({ where, orderBy, isConsistent: true });
        testMatch.same(
          [...first, ...second].map((r) => r.key),
          whole.slice(0, 6).map((r) => r.key),
        );
      }
    });

    test(`[record-t75] after is refused without an orderBy, with an offset, and with a place that is not one of the order`, async () => {
      const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
      const after = { values: [1], key: 'kl:02' };
      const refused = async (query: Parameters<StoreCollection['find']>[0]): Promise<void> => {
        const error = await col.find(query).then(
          () => undefined,
          (e: unknown) => e,
        );
        assert.ok(error instanceof DeveloperError);
        assert.equal(error.code, 'leyyo.record.store.invalid-after');
      };
      await refused({ after });
      await refused({ orderBy, after, offset: 0 });
      await refused({ orderBy, after, limit: 5, offset: 10 });
      // One value per order term, and a key.
      await refused({ orderBy, after: { values: [], key: 'kl:02' } });
      await refused({ orderBy, after: { values: [1, 2], key: 'kl:02' } });
      await refused({ orderBy, after: { values: [1], key: '' } });
      await refused({ orderBy, after: { values: [Number.NaN], key: 'kl:02' } });
      // The place of a record holds its order values (undefined for a missing one) and its key.
      testMatch.same(
        storeMatcher.position({ key: 'a', value: { rank: 2, at: { day: null } } }, [
          ...orderBy,
          { path: 'at.day', direction: 'desc' },
          { path: 'none', direction: 'asc' },
        ]),
        { values: [2, null, undefined], key: 'a' },
      );
    });

    test(`[record-t65] groups read with an order, a limit or an offset end their order with the group keys the order does not name`, async () => {
      // Six groups of one total each, written in no order of their keys.
      const names = ['d', 'a', 'f', 'c', 'e', 'b'];
      for (const [i, name] of names.entries()) {
        await col.upsert(`gt:${name}:1`, { t: 'gt', c: name, half: i % 2 === 0 ? 'x' : 'y', n: 1 });
        await col.upsert(`gt:${name}:2`, { t: 'gt', c: name, half: i % 2 === 0 ? 'x' : 'y', n: 2 });
      }
      const where = [{ path: 't', op: 'eq', values: ['gt'] }] as const;
      const values = [{ as: 'total', fn: 'sum', path: 'n' }] as const;
      const read = async (
        query: Omit<Parameters<StoreCollection['aggregate']>[0], 'where' | 'values' | 'groupBy'>,
        groupBy: readonly string[] = ['c'],
      ): Promise<string[]> =>
        (await col.aggregate({ where, groupBy, values, isConsistent: true, ...query })).groups.map(
          (group) => group.keys.join(''),
        );
      const sorted = [...names].sort();
      // Every total is 3: the order by it is decided by the group key, ascending.
      testMatch.same(await read({ orderBy: [{ by: 'total', direction: 'desc' }] }), sorted);
      // A limit or an offset alone, without an order.
      testMatch.same(await read({ limit: 4 }), sorted.slice(0, 4));
      testMatch.same(await read({ offset: 2 }), sorted.slice(2));
      // Pages of groups hold every group once.
      const pages: string[] = [];
      for (let offset = 0; offset < names.length; offset += 4) {
        pages.push(
          ...(await read({ orderBy: [{ by: 'total', direction: 'asc' }], limit: 4, offset })),
        );
      }
      testMatch.same(pages, sorted);
      // Two group keys, the order names the second: the first ends it.
      testMatch.same(await read({ orderBy: [{ by: 'half', direction: 'desc' }] }, ['c', 'half']), [
        'ay',
        'by',
        'cy',
        'dx',
        'ex',
        'fx',
      ]);
    });

    test(`[entity-t99] creates an index once`, async () => {
      const index = {
        name: `ix_${col.name}_t_n`,
        fields: ['t', 'n'],
        where: [{ path: 'b', op: 'undefined' as const }],
      };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
    });

    test(`[entity-t100] any: one element of a list matches every condition, also nested`, async () => {
      await col.upsert('l:a', {
        t: 'l',
        lines: [
          { sku: 'a', qty: 1 },
          { sku: 'b', qty: 5, parts: [{ id: 'p1', ok: true }] },
        ],
      });
      await col.upsert('l:b', { t: 'l', lines: [{ sku: 'a', qty: 3 }, 'loose'] });
      await col.upsert('l:c', { t: 'l', lines: { sku: 'a', qty: 3 } });
      const l = { path: 't', op: 'eq', values: ['l'] } as const;
      const line = (...where: StoreWhere[]): StoreWhere => ({ any: 'lines', where });
      testMatch.same(await keys(l, line({ path: 'sku', op: 'eq', values: ['a'] })), ['l:a', 'l:b']);
      // The same element, not one of each.
      testMatch.same(
        await keys(
          l,
          line({ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }),
        ),
        ['l:b'],
      );
      testMatch.same(
        await keys(
          l,
          line(
            { path: 'sku', op: 'eq', values: ['b'] },
            { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] },
          ),
        ),
        ['l:a'],
      );
      testMatch.same(await keys(l, line({ path: 'parts', op: 'undefined' })), ['l:a', 'l:b']);
      assert.equal(
        await col.count([l, line({ path: 'qty', op: 'gte', values: [3] })], {
          isConsistent: true,
        }),
        2,
      );
      await assert.rejects(col.find({ where: [{ any: 'lines', where: [] }] }), DeveloperError);
    });

    test(`[entity-t101] groups with values over numbers, HAVING, order, window and total`, async () => {
      await col.upsert('g:1', { t: 'g', c: 'x', n: 1, k: 'a' });
      await col.upsert('g:2', { t: 'g', c: 'x', n: 4 });
      await col.upsert('g:3', { t: 'g', c: 'y', n: 2 });
      await col.upsert('g:4', { t: 'g', c: 'y', n: '5' });
      await col.upsert('g:5', { t: 'g', c: 'z' });
      const where = [{ path: 't', op: 'eq', values: ['g'] }] as const;
      const values = [
        { as: 'lines', fn: 'count' },
        { as: 'total', fn: 'sum', path: 'n' },
        { as: 'mean', fn: 'avg', path: 'n' },
        { as: 'least', fn: 'min', path: 'n' },
        { as: 'most', fn: 'max', path: 'n' },
      ] as const;
      const all = await col.aggregate({
        where,
        groupBy: ['c'],
        values,
        orderBy: [{ by: 'c', direction: 'asc' }],
        isConsistent: true,
      });
      testMatch.same(all, {
        groups: [
          { keys: ['x'], values: { lines: 2, total: 5, mean: 2.5, least: 1, most: 4 } },
          { keys: ['y'], values: { lines: 2, total: 2, mean: 2, least: 2, most: 2 } },
          { keys: ['z'], values: { lines: 1, total: null, mean: null, least: null, most: null } },
        ],
        total: 3,
      });
      const having = await col.aggregate({
        where,
        groupBy: ['c'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
        having: [{ as: 'total', op: 'gt', values: [2] }],
        isConsistent: true,
      });
      testMatch.same(having, { groups: [{ keys: ['x'], values: { total: 5 } }], total: 1 });
      const page = await col.aggregate({
        where: [...where, { path: 'n', op: 'not-null' }],
        groupBy: ['c'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
        orderBy: [{ by: 'total', direction: 'desc' }],
        limit: 1,
        offset: 1,
        isConsistent: true,
      });
      testMatch.same(page, { groups: [{ keys: ['y'], values: { total: 2 } }], total: 2 });
      const whole = await col.aggregate({
        where,
        groupBy: [],
        values: [
          { as: 'lines', fn: 'count' },
          { as: 'tagged', fn: 'count', path: 'k' },
        ],
        isConsistent: true,
      });
      testMatch.same(whole, { groups: [{ keys: [], values: { lines: 5, tagged: 1 } }], total: 1 });
      const none = await col.aggregate({
        where: [{ path: 't', op: 'eq', values: ['none'] }],
        groupBy: [],
        values: [{ as: 'lines', fn: 'count' }],
        isConsistent: true,
      });
      testMatch.same(none.groups, [{ keys: [], values: { lines: 0 } }]);
      await assert.rejects(
        col.aggregate({ groupBy: ['c'], values, having: [{ as: 'nope', op: 'gt', values: [1] }] }),
        DeveloperError,
      );
      await assert.rejects(
        col.aggregate({ groupBy: ['c'], values, orderBy: [{ by: 'n', direction: 'asc' }] }),
        DeveloperError,
      );
    });

    test(`[entity-t102] or: branches of AND lists, also with any and nested or`, async () => {
      await col.upsert('o:a', { t: 'o', owner: 'u1', lines: [{ sku: 'a' }] });
      await col.upsert('o:b', { t: 'o', owner: 'u2', shared: true });
      await col.upsert('o:c', { t: 'o', owner: 'u2', lines: [{ sku: 'b' }], s: 'xyz' });
      await col.upsert('o:d', { t: 'o', owner: 'u3' });
      const o = { path: 't', op: 'eq', values: ['o'] } as const;
      const owner = (id: string): StoreWhere => ({ path: 'owner', op: 'eq', values: [id] });
      testMatch.same(await keys(o, { or: [[owner('u1')], [{ path: 'shared', op: 'true' }]] }), [
        'o:a',
        'o:b',
      ]);
      // A branch is an AND list.
      testMatch.same(
        await keys(o, {
          or: [[owner('u2'), { path: 'shared', op: 'undefined' }], [owner('u3')]],
        }),
        ['o:c', 'o:d'],
      );
      testMatch.same(
        await keys(o, {
          or: [
            [{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }] }],
            [{ path: 's', op: 'ends', values: ['yz'] }],
          ],
        }),
        ['o:a', 'o:c'],
      );
      // A nested or, beside other conditions.
      testMatch.same(
        await keys(
          o,
          { path: 'owner', op: 'not-eq', values: ['u3'] },
          {
            or: [[{ or: [[owner('u1')], [owner('u3')]] }], [{ path: 'shared', op: 'true' }]],
          },
        ),
        ['o:a', 'o:b'],
      );
      assert.equal(
        await col.count([o, { or: [[owner('u1')], [owner('u2')]] }], { isConsistent: true }),
        3,
      );
      await assert.rejects(col.find({ where: [{ or: [[owner('u1')]] }] }), DeveloperError);
      await assert.rejects(col.find({ where: [{ or: [[owner('u1')], []] }] }), DeveloperError);
    });

    test(`[entity-t103] select: only the paths asked for; lists whole, missing paths left out`, async () => {
      await col.upsert('p:a', {
        t: 'p',
        name: 'A',
        brand: { id: 'b1', name: 'Brand' },
        tags: [{ id: 'x' }],
        big: 'x'.repeat(100),
      });
      await col.upsert('p:b', { t: 'p', name: 'B' });
      const found = await col.find({
        where: [{ path: 't', op: 'eq', values: ['p'] }],
        orderBy: [{ path: 'name', direction: 'asc' }],
        select: ['name', 'brand.id', 'tags', 'nothing.here'],
        isConsistent: true,
      });
      testMatch.same(
        found.map((r) => [r.key, r.value]),
        [
          ['p:a', { name: 'A', brand: { id: 'b1' }, tags: [{ id: 'x' }] }],
          ['p:b', { name: 'B' }],
        ],
      );
      await assert.rejects(col.find({ select: ['bad path'] }), DeveloperError);
    });

    test(`[entity-t104] select: nulls and types kept, nested paths, a shorter path wins`, async () => {
      await col.upsert('s:a', {
        t: 's',
        k: 1,
        nil: null,
        flag: false,
        num: 2.5,
        text: 'x "y" \\ z',
        deep: { a: { b: 1, c: [1, { d: 2 }] }, e: 'f' },
        scalar: 'top',
        list: [{ id: 1 }],
        empty: {},
      });
      await col.upsert('s:b', { t: 's', k: 2, deep: { e: null } });
      const found = await col.find({
        where: [{ path: 't', op: 'eq', values: ['s'] }],
        orderBy: [{ path: 'k', direction: 'asc' }],
        select: [
          'nil',
          'flag',
          'num',
          'text',
          'deep.a.c',
          'deep.e',
          'deep.missing',
          'deep.a.b',
          'deep.a',
        ],
        isConsistent: true,
      });
      testMatch.same(
        found.map((r) => r.value),
        [
          {
            nil: null,
            flag: false,
            num: 2.5,
            text: 'x "y" \\ z',
            deep: { a: { b: 1, c: [1, { d: 2 }] }, e: 'f' },
          },
          { deep: { e: null } },
        ],
      );
      const none = await col.find({
        where: [{ path: 't', op: 'eq', values: ['s'] }],
        select: [],
        isConsistent: true,
      });
      testMatch.same(
        none.map((r) => r.value),
        [{}, {}],
      );
    });

    test(`[entity-t105] a list index over the elements is made once; intersects and includes answer`, async () => {
      await col.upsert('a:a', { t: 'a', acl: { tokens: ['r~1', 'r~2'] } });
      await col.upsert('a:b', { t: 'a', acl: { tokens: ['r~3'] } });
      await col.upsert('a:c', { t: 'a', acl: {} });
      const index = { name: `ix_${col.name}_acl_tokens`, fields: ['acl.tokens'], isList: true };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
      const a = { path: 't', op: 'eq', values: ['a'] } as const;
      testMatch.same(
        await keys(a, { path: 'acl.tokens', op: 'intersects', values: ['r~2', 'r~3'] }),
        ['a:a', 'a:b'],
      );
      testMatch.same(await keys(a, { path: 'acl.tokens', op: 'intersects', values: ['r~9'] }), []);
      testMatch.same(
        await keys(a, { path: 'acl.tokens', op: 'includes', values: ['r~1', 'r~2'] }),
        ['a:a'],
      );
      testMatch.same(await keys(a, { path: 'acl.tokens', op: 'not-intersects', values: ['r~1'] }), [
        'a:b',
      ]);
      await col.upsert('a:d', { t: 'a', acl: { tokens: ['r~2'] } });
      testMatch.same(await keys(a, { path: 'acl.tokens', op: 'intersects', values: ['r~2'] }), [
        'a:a',
        'a:d',
      ]);
    });

    test(`[entity-t106] a pattern's % _ and \\ match only themselves, * and ? any text`, async () => {
      await col.upsert('w:a', { t: 'w', s: 'a%b' });
      await col.upsert('w:b', { t: 'w', s: 'axxb' });
      await col.upsert('w:c', { t: 'w', s: 'a_b' });
      await col.upsert('w:d', { t: 'w', s: 'a\\b' });
      const w = { path: 't', op: 'eq', values: ['w'] } as const;
      const matching = (pattern: string): Promise<string[]> =>
        keys(w, { path: 's', op: 'matches', values: [pattern] });
      testMatch.same(await matching('a%b'), ['w:a']);
      testMatch.same(await matching('a_b'), ['w:c']);
      testMatch.same(await matching('a\\b'), ['w:d']);
      testMatch.same(await matching('a?b'), ['w:a', 'w:c', 'w:d']);
      testMatch.same(await matching('a*b'), ['w:a', 'w:b', 'w:c', 'w:d']);
      testMatch.same(await matching('%'), []);
      testMatch.same(await keys(w, { path: 's', op: 'not-matches', values: ['a_b'] }), [
        'w:a',
        'w:b',
        'w:d',
      ]);
    });

    test(`[record-t102] a regular expression decides on an empty text as on any other, and an empty expression matches every text`, async () => {
      await col.upsert('e:a', { t: 'e', s: '' });
      await col.upsert('e:b', { t: 'e', s: 'ab' });
      await col.upsert('e:c', { t: 'e', s: 5 });
      const e = { path: 't', op: 'eq', values: ['e'] } as const;
      const found = (op: 'matches' | 'not-matches', pattern: string): Promise<string[]> =>
        keys(e, { path: 's', op, values: [pattern], isRegexAllowed: true });
      testMatch.same(await found('matches', '//'), ['e:a', 'e:b']);
      testMatch.same(await found('not-matches', '//'), []);
      testMatch.same(await found('matches', '/^a?$/'), ['e:a']);
      testMatch.same(await found('not-matches', '/^a?$/'), ['e:b']);
      testMatch.same(await found('matches', '/^a/'), ['e:b']);
      testMatch.same(await found('not-matches', '/^a/'), ['e:a']);
    });
  });

  describe(`transactions`, () => {
    test(`[entity-t107] commits every write of the work`, async (ctx) => {
      // A replica without transactions (ClickHouse) is written by one writer, never in one.
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await col.store.transaction(async (tx) => {
        await tx.insert(col, 't1', { v: 1 });
        await tx.insert(col, 't2', { v: 2 });
        const read = await tx.get(col, 'k2');
        if (read !== undefined) {
          await tx.replace(col, read, { a: 'tx' });
        }
      });
      testMatch.same(
        (await col.getMany(['t1', 't2'])).map((r) => r?.value),
        [{ v: 1 }, { v: 2 }],
      );
      testMatch.same((await col.get('k2'))?.value, { a: 'tx' });
    });

    test(`[entity-t108] a failing write rolls back the others and comes out as it was`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't3', { v: 3 });
          const read = await tx.get(col, 't1');
          if (read !== undefined) {
            await tx.remove(col, read);
          }
          await tx.insert(col, 't2', { v: 'again' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof StoreExistsError);
      assert.equal(await col.exists('t3'), false);
      assert.equal(await col.exists('t1'), true);
    });

    test(`[entity-t109] a failed transaction keeps the writes others made meanwhile`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions || target?.isSerialized === true) {
        ctx.skip();
      }
      await col.insert('o1', { v: 1 });
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't4', { v: 4 });
          // Another caller writes outside the transaction before it fails.
          await col.remove('o1');
          await col.insert('o2', { v: 2 });
          await tx.insert(col, 't2', { v: 'again' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof StoreExistsError);
      assert.equal(await col.exists('t4'), false);
      assert.equal(await col.exists('o1'), false);
      assert.equal(await col.exists('o2'), true);
    });

    test(`[record-t127] afterCommit runs in order once the writes are kept, never after a rollback, and a throw of it fails nothing`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      const seen: string[] = [];
      const written = await col.store.transaction(async (tx) => {
        await tx.insert(col, 'after-1', { n: 1 });
        tx.afterCommit(() => seen.push('first'));
        tx.afterCommit(() => {
          throw new TypeError('the work after the commit failed');
        });
        tx.afterCommit(() => seen.push('last'));
        seen.push('work');
        return 'written';
      });
      assert.equal(written, 'written');
      // The work itself may have run more than once.
      assert.deepEqual(seen.slice(-3), ['work', 'first', 'last']);
      assert.equal(seen.filter((s) => s === 'first').length, 1);
      const undo = new TypeError('undo');
      const error: unknown = await col.store
        .transaction((tx) => {
          tx.afterCommit(() => seen.push('undone'));
          return Promise.reject(undo);
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.equal(error, undo);
      col.store.afterCommit(() => seen.push('alone'));
      assert.ok(!seen.includes('undone') && seen.at(-1) === 'alone');
    });

    test(`[entity-t110] an error of the work's own comes out as it was thrown, never as a store error`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      // A mistake of the work, after a write: it rolls back, the error stays the work's.
      const own = new TypeError('not a store error');
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't5', { v: 5 });
          throw own;
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.equal(error, own);
      assert.equal(await col.exists('t5'), false);
    });
  });

  describe(`checks and failures`, () => {
    test(`[entity-t111] refuses invalid keys, paths and conditions`, async () => {
      await assert.rejects(col.get(''), DeveloperError);
      await assert.rejects(col.find({ where: [{ path: 'a b', op: 'null' }] }), DeveloperError);
      await assert.rejects(col.find({ where: [{ path: 'a', op: 'eq' }] }), DeveloperError);
      await assert.rejects(
        col.find({ where: [{ path: 'a', op: 'gt', values: [1, 'x'] }] }),
        DeveloperError,
      );
      await assert.rejects(col.find({ limit: -1 }), DeveloperError);
      await assert.rejects(col.increment('c', { delta: 0 }), DeveloperError);
    });

    test(`[record-t93] a write the driver stops as an abort is a StoreAbortedError with the driver's error as cause; nothing is written and the same write passes when tried again`, async (ctx) => {
      const abort = target?.abort;
      if (abort === undefined) {
        ctx.skip();
        return;
      }
      const error: unknown = await abort(() => col.insert('ab1', { v: 1 })).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof StoreAbortedError);
      // A conflict (409), never a moved CAS: the caller needs no new read.
      assert.equal(error.params['$status'], 409);
      assert.ok(!(error instanceof StoreChangedError));
      // The store and the collection are named (a document store by its own name).
      assert.equal(typeof error.params['connection'], 'string');
      assert.equal(error.params['driver'], col.store.tech);
      assert.equal(error.params['collection'], col.name);
      assert.equal(error.$causes.length > 0, true);
      assert.equal(await col.exists('ab1'), false);
      await col.insert('ab1', { v: 1 });
      assert.equal(await col.exists('ab1'), true);
    });

    test(`[record-t94] one of two transactions that wait for each other is stopped with StoreAbortedError and writes nothing; the other one commits`, async (ctx) => {
      if (target?.isLocking !== true || !col.store.capabilities.hasTransactions) {
        ctx.skip();
        return;
      }
      await col.insert('dl-left', { v: 0 });
      await col.insert('dl-right', { v: 0 });
      // No wait decides the order: each takes its second lock only once both hold their first.
      let arrived = 0;
      let open: () => void = () => undefined;
      const both = new Promise<void>((resolve) => {
        open = resolve;
      });
      const locking =
        (one: string, other: string, written: string) =>
        async (tx: StoreTransaction): Promise<string> => {
          await tx.insert(col, written, { v: 1 });
          await tx.get(col, one);
          if (++arrived >= 2) {
            open();
          }
          await both;
          await tx.get(col, other);
          return written;
        };
      const results = await Promise.allSettled([
        col.store.transaction(locking('dl-left', 'dl-right', 'dl-a')),
        col.store.transaction(locking('dl-right', 'dl-left', 'dl-b')),
      ]);
      const stopped = results.filter((r) => r.status === 'rejected');
      const landed = results.filter((r) => r.status === 'fulfilled');
      assert.equal(stopped.length, 1);
      assert.equal(landed.length, 1);
      const error: unknown = stopped[0]?.reason;
      assert.ok(error instanceof StoreAbortedError);
      assert.equal(typeof error.params['connection'], 'string');
      assert.equal(error.params['driver'], col.store.tech);
      assert.equal(error.$causes.length > 0, true);
      // The stopped transaction wrote nothing; the same work passes when it runs again.
      const kept = landed[0]?.value;
      const lost = kept === 'dl-a' ? 'dl-b' : 'dl-a';
      assert.equal(await col.exists(kept ?? ''), true);
      assert.equal(await col.exists(lost), false);
      arrived = 2;
      const again =
        lost === 'dl-a'
          ? locking('dl-left', 'dl-right', 'dl-a')
          : locking('dl-right', 'dl-left', 'dl-b');
      assert.equal(await col.store.transaction(again), lost);
      assert.equal(await col.exists(lost), true);
    }, 60_000);

    test(`[entity-t112] answers a ping while connected`, async () => {
      await assert.doesNotReject(col.store.ping());
    });

    test(
      `[entity-t113] fails with StoreUnavailableError once closed`,
      async () => {
        await target?.dispose?.();
        target = { collection: col };
        await col.store.close();
        await assert.rejects(col.get('k1'), StoreUnavailableError);
        await assert.rejects(col.store.ping(), StoreUnavailableError);
      },
      SETUP_MS,
    );

    test(`[entity-t114] refuses paths through __proto__, constructor or prototype`, async () => {
      for (const segment of ['__proto__', 'constructor', 'prototype']) {
        await assert.rejects(
          col.patch('k1', { set: { [`${segment}.polluted`]: 1 } }),
          DeveloperError,
        );
        await assert.rejects(col.patch('k1', { set: { [`a.${segment}`]: 1 } }), DeveloperError);
        await assert.rejects(col.patch('k1', { unset: [`${segment}.x`] }), DeveloperError);
        await assert.rejects(
          col.find({ where: [{ path: `${segment}.x`, op: 'null' }] }),
          DeveloperError,
        );
      }
      assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    });
  });
}

/**
 * Unique indexes, for every driver: `recordStoreUniqueSuite(2, 5, create)` after `recordStoreSuite`,
 * on a collection of its own. A store with `hasUniqueIndexes` must enforce them; one without must
 * refuse them.
 */
export function recordStoreUniqueSuite(
  _file: number,
  _section: number,
  create: RecordStoreSuiteFactory,
): void {
  let target: RecordStoreSuiteTarget | undefined;
  let col: StoreCollection;
  const hasUnique = (): boolean => col.store.capabilities.hasUniqueIndexes;
  const indexOf = async (call: Promise<unknown>): Promise<unknown> => {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof StoreExistsError);
    return error.params['index'];
  };

  describe(`unique indexes`, () => {
    beforeAll(async () => {
      target = await create(`unique_${String(process.pid)}_${String(Date.now())}`);
      col = target.collection;
    }, SETUP_MS);

    afterAll(async () => {
      if (target === undefined) {
        return;
      }
      await target.dispose?.();
      await col.store.close();
    }, SETUP_MS);

    const code = (): string => `ux_${col.name}_code`;
    const scopeSku = (): string => `ux_${col.name}_scope_sku`;

    test(`[entity-t115] a second record with the values fails with the index; missing values and records outside the condition do not count`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      const index = {
        name: code(),
        fields: ['code'],
        unique: true,
        where: [{ path: 'trashedAt', op: 'undefined' as const }],
      };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
      await col.insert('a', { code: 'x' });
      assert.equal(await indexOf(col.insert('b', { code: 'x' })), code());
      assert.equal(await col.exists('b'), false);
      await col.insert('c', { other: 1 });
      await col.insert('d', { other: 2 });
      await col.insert('t', { code: 'x', trashedAt: '2026-11-07' });
    });

    test(`[entity-t116] replace, patch and upsert are checked too`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('e', { code: 'y' });
      assert.equal(await indexOf(col.replace('e', { code: 'x' })), code());
      assert.equal(await indexOf(col.patch('e', { set: { code: 'x' } })), code());
      assert.equal(await indexOf(col.upsert('f', { code: 'x' })), code());
      testMatch.same((await col.get('e'))?.value, { code: 'y' });
      await col.replace('e', { code: 'y', more: true });
    });

    test(`[entity-t117] a transaction that breaks it writes nothing`, async (ctx) => {
      if (!hasUnique() || !col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 'g1', { code: 'w' });
          await tx.insert(col, 'g2', { code: 'x' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof StoreExistsError);
      assert.equal(error.params['index'], code());
      testMatch.same(await col.getMany(['g1', 'g2']), [undefined, undefined]);
    });

    test(`[entity-t118] several fields are unique together`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.ensureIndex({ name: scopeSku(), fields: ['scope', 'sku'], unique: true });
      await col.insert('h', { scope: 1, sku: 'z' });
      await col.insert('i', { scope: 2, sku: 'z' });
      await col.insert('n', { sku: 'z' });
      assert.equal(await indexOf(col.insert('j', { scope: 1, sku: 'z' })), scopeSku());
    });

    test(`[entity-t119] a removed record frees its values`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.remove('a');
      await col.insert('b', { code: 'x' });
    });

    test(`[entity-t120] an index the records already break is not made`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('k', { dup: 1 });
      await col.insert('l', { dup: 1 });
      await assert.rejects(
        col.ensureIndex({ name: `ux_${col.name}_dup`, fields: ['dup'], unique: true }),
        StoreExistsError,
      );
      await col.insert('m', { dup: 1 });
    });

    test(`[entity-t121] a store without unique indexes refuses one`, async (ctx) => {
      if (hasUnique()) {
        ctx.skip();
      }
      await assert.rejects(
        col.ensureIndex({ name: `ux_${col.name}_code`, fields: ['code'], unique: true }),
        DeveloperError,
      );
    });
  });
}
