// How the transactions of a SQL record store run on its database's connection, tested per driver.
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  RecordCollection,
  type RecordCollectionOptions,
  type StoreCollection,
  StoreExistsError,
} from '@leyyo/record';
import type { SqlRecordStore } from '@leyyo/record-sql';

/** A collection of a store on a pool of its own. */
export interface SqlJoinedRun {
  readonly database: SqlRecordStore['native'];
  readonly collection: StoreCollection;
  /** Drops what the test made and closes the database. */
  readonly dispose: () => Promise<void>;
}

/** A record collection on the store of the run, its table made. */
async function define(
  run: SqlJoinedRun,
  name: string,
  options: Partial<RecordCollectionOptions> = {},
): Promise<RecordCollection<{ n: number }>> {
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
  const store = run.collection.store.name;
  const records = RecordCollection.define<{ n: number }>({
    namespace: 'joined',
    name,
    store,
    ...options,
  });
  await records.ensure();
  return records;
}

/**
 * The tests of a driver (its class of `@leyyo/sql-*`): `open` connects with at most two connections,
 * `acquireMs` for one.
 */
export function sqlJoinedSuite(
  driver: { readonly prototype: SqlRecordStore['native'] },
  open: (name: string, acquireMs: number) => Promise<SqlJoinedRun>,
): void {
  describe('a transaction of the database', () => {
    test('[record-t112] every write joins the open transaction: rolled back with it, and never waiting for its locks', async () => {
      const { database, collection, dispose } = await open(`joined_${String(Date.now())}`, 3000);
      try {
        await collection.insert('kept', { n: 0 });
        const undo = new TypeError('undo');
        const error = await testTool.rejectionOf(
          database.transaction(async () => {
            await collection.insert('one', { n: 1 });
            await collection.upsert('two', { n: 1 });
            await collection.replace('kept', { n: 1 });
            // The row is locked by the replace above.
            await collection.patch('kept', { set: { n: 2 } });
            assert.deepEqual((await collection.get('kept'))?.value, { n: 2 });
            throw undo;
          }),
        );
        assert.equal(error, undo);
        assert.equal(await collection.get('one'), undefined);
        assert.equal(await collection.get('two'), undefined);
        assert.deepEqual((await collection.get('kept'))?.value, { n: 0 });
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t113] an upsert waits for a free connection no longer than the pool says', async () => {
      const { database, collection, dispose } = await open(`limited_${String(Date.now())}`, 500);
      const release = Promise.withResolvers<undefined>();
      const held = [1, 2].map(() =>
        database.transaction(async (tx) => {
          await tx.execute(database.tech === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1');
          await release.promise;
        }),
      );
      try {
        await testTool.settle(100);
        const upsert = collection.upsert('late', { n: 1 }).then(
          () => 'written',
          (e: unknown) => e,
        );
        const ended = await Promise.race([upsert, testTool.settle(5000)]);
        assert.ok(ended instanceof Error);
        const names = [ended, ended.cause].map((e) => (e instanceof Error ? e.name : ''));
        assert.ok(names.includes('SqlTimeoutError'), names.join(', '));
      } finally {
        release.resolve(undefined);
        await Promise.all(held);
        await dispose();
      }
    }, 30_000);

    test('[record-t121] a deadlock inside the open transaction ends it: its retries run the whole work again, and nothing of it is lost', async () => {
      const run = await open(`deadlock_${String(Date.now())}`, 5000);
      const { database, collection, dispose } = run;
      try {
        const records = await define(run, 'lines');
        const weights = Array.from({ length: 30 }, (_v, i) => `w${String(i)}`);
        for (const key of ['k1', 'k2', ...weights]) {
          await records.insertIfAbsent(key, { n: 0 });
        }
        const rows = records.collection;
        const [first, second] = [
          Promise.withResolvers<undefined>(),
          Promise.withResolvers<undefined>(),
        ];
        let tries = 0;
        const other = database.transaction(
          async () => {
            tries += 1;
            for (const key of [...weights, 'k2']) {
              await rows.replace(key, { n: 9 });
            }
            second.resolve(undefined);
            await first.promise;
            await testTool.settle(300);
            await rows.replace('k1', { n: 9 });
          },
          { retries: 5 },
        );
        await second.promise;
        const order = database.transaction(
          async () => {
            tries += 1;
            await records.insertIfAbsent('order', { n: 1 });
            await rows.replace('k1', { n: 1 });
            first.resolve(undefined);
            return records.insertMany(
              ['line-2', 'k2', 'line-1'].map((key) => ({ key, value: { n: 1 } })),
            );
          },
          { retries: 5 },
        );
        const [written] = await Promise.all([order, other]);
        assert.deepEqual(
          written.map((r) => r.isInserted),
          [true, false, true],
        );
        const kept = await collection.store.collection(records.table).getMany(['order', 'line-1']);
        assert.deepEqual(
          kept.map((r) => r?.value),
          [{ n: 1 }, { n: 1 }],
        );
        // Oracle refuses a taken key at once, without a wait for its row: no deadlock.
        assert.equal(tries > 2, database.tech !== 'oracle');
      } finally {
        await dispose();
      }
    }, 60_000);

    test('[record-t122] a key that is taken leaves the open transaction usable', async () => {
      const run = await open(`taken_${String(Date.now())}`, 3000);
      try {
        const records = await define(run, 'taken');
        await records.insertIfAbsent('a', { n: 1 });
        const inserts = await run.database.transaction(async () => {
          const again = await records.insertIfAbsent('a', { n: 2 });
          const many = await records.insertMany([
            { key: 'b', value: { n: 2 } },
            { key: 'a', value: { n: 2 } },
            { key: 'b', value: { n: 3 } },
          ]);
          return [again, ...many].map((r) => r.isInserted);
        });
        assert.deepEqual(inserts, [false, true, false, false]);
        assert.deepEqual((await records.get('b'))?.value, { n: 2 });
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t123] a counter counts outside the open transaction: no writer waits for it, and a rollback gives no number twice', async () => {
      const { database, collection, dispose } = await open(`counter_${String(Date.now())}`, 3000);
      try {
        await collection.increment('ids');
        const end = Promise.withResolvers<undefined>();
        const undo = new TypeError('undo');
        let inside: number | undefined;
        const outer = testTool.rejectionOf(
          database.transaction(async () => {
            await collection.insert('order', { n: 1 });
            inside = await collection.increment('ids');
            await end.promise;
            throw undo;
          }),
        );
        await testTool.settle(200);
        const other = await Promise.race([
          collection.increment('ids'),
          testTool.settle(2000).then(() => 'waited'),
        ]);
        end.resolve(undefined);
        assert.equal(await outer, undo);
        assert.deepEqual([inside, other], [2, 3]);
        assert.equal(await collection.get('order'), undefined);
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t124] afterCommit waits for the commit of the open transaction and never runs after its rollback', async () => {
      const { database, collection, dispose } = await open(`after_${String(Date.now())}`, 3000);
      const { store } = collection;
      const seen: string[] = [];
      const write = async (key: string): Promise<void> => {
        await store.transaction(async (tx) => {
          await tx.insert(collection, key, { n: 1 });
          tx.afterCommit(() => seen.push(`tx ${key}`));
        });
        store.afterCommit(() => seen.push(`store ${key}`));
        seen.push(`written ${key}`);
      };
      try {
        assert.equal(store.isInTransaction, false);
        await database.transaction(async () => {
          assert.equal(store.isInTransaction, true);
          await write('a');
        });
        assert.deepEqual(seen.splice(0), ['written a', 'tx a', 'store a']);
        const undo = new TypeError('undo');
        const error = await testTool.rejectionOf(
          database.transaction(async () => {
            await write('b');
            throw undo;
          }),
        );
        assert.equal(error, undo);
        assert.deepEqual(seen.splice(0), ['written b']);
        await write('c');
        assert.deepEqual(seen, ['tx c', 'store c', 'written c']);
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t125] a collection that joins no transaction keeps its writes after a rollback, and others see them at once', async () => {
      const run = await open(`apart_${String(Date.now())}`, 3000);
      try {
        const leases = await define(run, 'leases', { shouldJoinTransaction: false });
        const undo = new TypeError('undo');
        const error = await testTool.rejectionOf(
          run.database.transaction(async () => {
            await run.collection.insert('order', { n: 1 });
            await leases.insertIfAbsent('a', { n: 1 });
            await leases.modify('a', (v) => ({ n: (v?.n ?? 0) + 1 }));
            await leases.insertMany([{ key: 'b', value: { n: 1 } }]);
            throw undo;
          }),
        );
        assert.equal(error, undo);
        assert.equal(await run.collection.get('order'), undefined);
        assert.deepEqual((await leases.get('a'))?.value, { n: 2 });
        assert.deepEqual((await leases.get('b'))?.value, { n: 1 });
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t126] a table made inside an open transaction commits nothing of it', async () => {
      const { database, collection, dispose } = await open(`ddl_${String(Date.now())}`, 3000);
      try {
        const undo = new TypeError('undo');
        const error = await testTool.rejectionOf(
          database.transaction(async () => {
            await collection.insert('order', { n: 1 });
            const made = collection.store.collection('made');
            await made.ensureCollection();
            await made.ensureIndex({ name: 'ix_made_n', fields: ['n'] });
            throw undo;
          }),
        );
        assert.equal(error, undo);
        assert.equal(await collection.get('order'), undefined);
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t133] a record another process wrote after the first read of the open transaction is seen by its writes', async () => {
      const run = await open(`snapshot_${String(Date.now())}`, 3000);
      try {
        const records = await define(run, 'snapshot');
        await records.insertIfAbsent('changed', { n: 1 });
        const written = await run.database.transaction(async () => {
          // The first read fixes what the plain reads of the transaction see (MySQL).
          await records.get('changed');
          await records.collection.store.outsideTransaction(async () => {
            for (const key of ['one', 'many', 'upsert']) {
              await records.insertIfAbsent(key, { n: 5 });
            }
            await records.upsert('changed', { n: 7 });
          });
          const one = await records.insertIfAbsent('one', { n: 1 });
          const [many] = await records.insertMany([
            { key: 'many', value: { n: 1 } },
            { key: 'new', value: { n: 1 } },
          ]);
          await records.upsert('upsert', { n: 6 });
          await records.modify('changed', (v) => ({ n: (v?.n ?? 0) + 1 }));
          return [one.isInserted, one.record.value, many];
        });
        assert.deepEqual(written, [false, { n: 5 }, { isInserted: false, value: { n: 5 } }]);
        assert.deepEqual((await records.get('upsert'))?.value, { n: 6 });
        assert.deepEqual((await records.get('changed'))?.value, { n: 8 });
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t134] work outside the open transaction that gets no connection says that the pool is too small for it', async () => {
      const { database, collection, dispose } = await open(`small_${String(Date.now())}`, 500);
      try {
        await collection.increment('ids');
        const both = Promise.withResolvers<undefined>();
        let started = 0;
        const one = (key: string): Promise<unknown> =>
          testTool.rejectionOf(
            database.transaction(async () => {
              await collection.insert(key, { n: 1 });
              started += 1;
              if (started === 2) {
                both.resolve(undefined);
              }
              await both.promise;
              const error = await testTool.rejectionOf(collection.increment('ids'));
              // Neither gives its connection back before the other one gave up.
              await testTool.settle(1000);
              throw error;
            }),
          );
        for (const error of await Promise.all([one('a'), one('b')])) {
          assert.ok(error instanceof DeveloperError, String(error));
          assert.equal(error.code, 'leyyo.record.sql.pool-too-small');
        }
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t135] ensure inside the open transaction makes nothing that exists, and refuses at once an index on a table it wrote', async () => {
      const run = await open(`held_${String(Date.now())}`, 3000);
      try {
        const records = await define(run, 'held', { indexes: [{ name: 'n', fields: ['n'] }] });
        const error = await testTool.rejectionOf(
          run.database.transaction(async () => {
            await records.insertIfAbsent('a', { n: 1 });
            const ensured = await Promise.race([
              records.ensure().then(() => 'ensured'),
              testTool.settle(5000),
            ]);
            assert.equal(ensured, 'ensured');
            const missing = { name: 'ix_held_more', fields: ['m'] };
            await records.collection.ensureIndex(missing);
          }),
        );
        assert.ok(error instanceof DeveloperError, String(error));
        assert.equal(error.code, 'leyyo.record.sql.index-in-transaction');
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t136] a counter the open transaction wrote itself is refused at once', async () => {
      const { database, collection, dispose } = await open(`seeded_${String(Date.now())}`, 3000);
      try {
        const error = await testTool.rejectionOf(
          database.transaction(async () => {
            await collection.upsert('ids', { value: 100 });
            await Promise.race([collection.increment('ids'), testTool.settle(5000)]);
          }),
        );
        assert.ok(error instanceof DeveloperError, String(error));
        assert.equal(error.code, 'leyyo.record.sql.counter-in-transaction');
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t137] insertMany inside the open transaction is all or none, also when its error is caught', async () => {
      const run = await open(`whole_${String(Date.now())}`, 3000);
      try {
        // SQL Server has no unique index: there only what is kept is tested.
        const { hasUniqueIndexes } = run.collection.store.capabilities;
        const records = await define(run, 'whole', {
          indexes: hasUniqueIndexes ? [{ name: 'n', fields: ['n'], unique: true }] : [],
        });
        await records.insertIfAbsent('taken', { n: 1 });
        await run.database.transaction(async () => {
          await records.insertIfAbsent('before', { n: 2 });
          if (hasUniqueIndexes) {
            const error = await testTool.rejectionOf(
              records.insertMany([
                { key: 'a', value: { n: 3 } },
                { key: 'b', value: { n: 1 } },
              ]),
            );
            assert.ok(error instanceof StoreExistsError, String(error));
          }
          // Two at once: each is undone or kept on its own.
          await Promise.all(
            [10, 20].map((n) =>
              records.insertMany([
                { key: `c${String(n)}`, value: { n } },
                { key: `d${String(n)}`, value: { n: n + 1 } },
              ]),
            ),
          );
        });
        const keys = ['taken', 'before', 'a', 'b', 'c10', 'd10', 'c20', 'd20'];
        const kept = await records.collection.getMany(keys);
        assert.deepEqual(
          kept.flatMap((r) => (r === undefined ? [] : [r.key])),
          ['taken', 'before', 'c10', 'd10', 'c20', 'd20'],
        );
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t138] two open transactions that both met a taken key read it and go on: no deadlock', async () => {
      const run = await open(`shared_${String(Date.now())}`, 3000);
      try {
        const records = await define(run, 'shared');
        await records.insertIfAbsent('a', { n: 1 });
        const both = Promise.withResolvers<undefined>();
        let refused = 0;
        const one = (): Promise<unknown> =>
          run.database.transaction(async () => {
            await testTool.rejectionOf(records.collection.insert('a', { n: 2 }));
            refused += 1;
            if (refused === 2) {
              both.resolve(undefined);
            }
            // SQL Server lets the second insert wait for the first transaction.
            await Promise.race([both.promise, testTool.settle(500)]);
            return (await records.insertIfAbsent('a', { n: 2 })).record.value;
          });
        assert.deepEqual(await Promise.all([one(), one()]), [{ n: 1 }, { n: 1 }]);
      } finally {
        await run.dispose();
      }
    }, 30_000);

    test('[record-t139] a counter is refused only when the open transaction holds its row', async () => {
      const { database, collection, dispose } = await open(`free_${String(Date.now())}`, 3000);
      const { store } = collection;
      const counted = (work: () => Promise<unknown>): Promise<unknown> =>
        database.transaction(async () => {
          await work().catch(() => undefined);
          return Promise.race([
            collection.increment('ids').then(
              () => 'counted',
              (e: unknown) => (e instanceof DeveloperError ? e.code : e),
            ),
            testTool.settle(2000).then(() => 'waited'),
          ]);
        });
      const refused = 'leyyo.record.sql.counter-in-transaction';
      const undo = new TypeError('undo');
      const { tech } = database;
      try {
        await collection.increment('ids');
        assert.deepEqual(
          [
            await counted(() => collection.insert('ids', { value: 0 })),
            await counted(() => collection.patch('ids', { set: { value: 1 } }, { cas: 'old' })),
            await counted(() => collection.remove('ids', { cas: 'old' })),
            await counted(() =>
              store.savepoint(async () => {
                await collection.replace('ids', { value: 9 });
                throw undo;
              }),
            ),
            await counted(() => store.savepoint(() => collection.replace('ids', { value: 9 }))),
          ],
          [
            tech === 'mysql' || tech === 'mssql' ? refused : 'counted',
            // Read with a lock before the CAS is compared.
            refused,
            tech === 'mysql' ? refused : 'counted',
            'counted',
            refused,
          ],
        );
      } finally {
        await dispose();
      }
    }, 60_000);

    test('[record-t140] a single write beside an insertMany that fails is not undone with it', async () => {
      const run = await open(`beside_${String(Date.now())}`, 3000);
      try {
        const records = await define(run, 'beside');
        const { collection } = records;
        const undo = new TypeError('undo');
        await records.insertIfAbsent('there', { n: 1 });
        await run.database.transaction(async () => {
          const failing = collection.store.savepoint(async () => {
            await collection.insert('undone', { n: 1 });
            await testTool.settle(50);
            throw undo;
          });
          // One begun before the savepoint, one while it runs, each of several statements.
          const [error] = await Promise.all([
            testTool.rejectionOf(failing),
            records.insertIfAbsent('single', { n: 1 }),
            collection.upsert('upsert', { n: 1 }),
            collection.patch('there', { set: { n: 2 } }),
          ]);
          assert.equal(error, undo);
          const before = collection.upsert('before', { n: 1 });
          const again = testTool.rejectionOf(
            collection.store.savepoint(() => Promise.reject(undo)),
          );
          await Promise.all([before, again]);
        });
        const kept = await collection.getMany(['single', 'upsert', 'there', 'before', 'undone']);
        assert.deepEqual(
          kept.map((r) => r?.value),
          [{ n: 1 }, { n: 1 }, { n: 2 }, { n: 1 }, undefined],
        );
      } finally {
        await run.dispose();
      }
    }, 30_000);

    /** Runs the work and answers the rejections nobody heard until shortly after it. */
    const unheardIn = async (work: () => Promise<unknown>, waitMs = 300): Promise<unknown[]> => {
      const unheard: unknown[] = [];
      const listen = (e: unknown): void => {
        unheard.push(e);
      };
      process.on('unhandledRejection', listen);
      try {
        await work();
        await testTool.settle(waitMs);
      } finally {
        process.off('unhandledRejection', listen);
      }
      return unheard;
    };

    test('[record-t142] writes that still waited when their transaction or savepoint was given up are not written outside it', async () => {
      const run = await open(`late_${String(Date.now())}`, 3000);
      const { database, collection, dispose } = run;
      const { store } = collection;
      try {
        await collection.insert('taken', { n: 1 });
        const late = ['a', 'b', 'c', 'd', 'e'];
        const all = (): Promise<unknown> =>
          Promise.all([
            collection.insert('taken', { n: 2 }),
            collection.insert('a', { n: 1 }),
            collection.upsert('b', { n: 1 }),
            collection.insert('c', { n: 1 }),
            store.transaction((tx) => tx.insert(collection, 'd', { n: 1 })),
            store.savepoint(() => collection.insert('e', { n: 1 })),
          ]);
        const unheard = await unheardIn(async () => {
          const error = await testTool.rejectionOf(database.transaction(all));
          assert.ok(error instanceof StoreExistsError, String(error));
        });
        assert.deepEqual(unheard, []);
        const none = late.map(() => undefined);
        assert.deepEqual(await collection.getMany(late), none);
        const undone = await unheardIn(() =>
          database.transaction(async () => {
            await testTool.rejectionOf(store.savepoint(all));
            await collection.insert('kept', { n: 1 });
          }),
        );
        assert.deepEqual(undone, []);
        assert.deepEqual(await collection.getMany(late), none);
        assert.deepEqual((await collection.get('kept'))?.value, { n: 1 });
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t143] a call of several steps writes nothing more once its transaction was given up between them', async () => {
      const run = await open(`steps_${String(Date.now())}`, 3000);
      const { database, dispose } = run;
      try {
        // The clock is read from the database at every use: one more step.
        const records = await define(run, 'steps', {
          claims: { due: 'due', token: 'token', until: 'until' },
          ttl: 'due2',
          clockRefreshMs: 0,
        });
        const seeded = { n: 0, due: 1, due2: 9e14 };
        for (const key of ['modified', 'due']) {
          await records.insertIfAbsent(key, seeded);
        }
        await records.insertIfAbsent('expired', { n: 0, due: 9e14, due2: 1 } as { n: number });
        const steps: Record<string, () => Promise<unknown>> = {
          modify: () => records.modify('modified', (v) => ({ ...seeded, n: (v?.n ?? 0) + 1 })),
          upsert: () => records.upsert('upserted', seeded),
          insertIfAbsent: () => records.insertIfAbsent('expired', seeded),
          insertMany: () =>
            records.insertMany([
              { key: 'm1', value: seeded },
              { key: 'm2', value: seeded },
            ]),
          insertOne: () => records.insertMany([{ key: 'm3', value: seeded }]),
          claimDue: () => records.claimDue({ limit: 5, leaseMs: 60_000 }),
          expire: () => records.expire(),
          transaction: () => records.transaction((view) => view.upsert('viewed', seeded)),
        };
        const keys = ['modified', 'due', 'expired', 'upserted', 'm1', 'm2', 'm3', 'viewed'];
        const state = async (): Promise<unknown> =>
          (await records.collection.getMany(keys)).map((r) => r?.value);
        const before = await state();
        for (const [name, step] of Object.entries(steps)) {
          for (let delay = 0; delay < 12; delay++) {
            const undo = new TypeError('undo');
            const unheard = await unheardIn(async () => {
              let settled: Promise<unknown> = Promise.resolve();
              const error = await testTool.rejectionOf(
                database.transaction(() => {
                  const work = step();
                  settled = work.catch(() => undefined);
                  const fail = async (): Promise<never> => {
                    await (delay === 0 ? undefined : testTool.settle(delay));
                    throw undo;
                  };
                  return Promise.all([fail(), work]);
                }),
              );
              assert.equal(error, undo);
              await settled;
            }, 5);
            assert.deepEqual(unheard, []);
            assert.deepEqual(await state(), before, `${name} after ${String(delay)} ms`);
          }
        }
      } finally {
        await dispose();
      }
    }, 60_000);

    test('[record-t144] a write that waits for a savepoint which waits for it ends with an error that says so, and none behind it slips into the savepoint', async () => {
      const { database, collection, dispose } = await open(`cycle_${String(Date.now())}`, 3000);
      const { store } = collection;
      Object.defineProperty(store, 'savepointWaitMs', { value: 300 });
      try {
        const error = await testTool.rejectionOf(
          database.transaction(async () => {
            const parent = Promise.withResolvers<unknown>();
            const child = store.savepoint(async () => {
              await collection.insert('child', { n: 1 });
              await parent.promise;
            });
            const write = collection.insert('parent', { n: 1 });
            write.then(parent.resolve, parent.reject);
            await Promise.all([child, write]);
          }),
        );
        assert.ok(error instanceof DeveloperError, String(error));
        assert.equal(error.code, 'leyyo.record.sql.savepoint-wait');
        const kept = await database.transaction(async () => {
          const undo = new TypeError('undo');
          const long = testTool.rejectionOf(
            store.savepoint(async () => {
              await collection.insert('undone', { n: 1 });
              await testTool.settle(900);
              throw undo;
            }),
          );
          const first = testTool.rejectionOf(collection.insert('first', { n: 1 }));
          await testTool.settle(500);
          const second = Promise.allSettled([collection.insert('second', { n: 1 })]);
          assert.equal(await long, undo);
          assert.ok((await first) instanceof DeveloperError);
          await second;
          await collection.insert('third', { n: 1 });
          return collection.getMany(['undone', 'first', 'third']);
        });
        assert.deepEqual(
          kept.map((r) => r?.key),
          [undefined, undefined, 'third'],
        );
        assert.equal(await collection.get('child'), undefined);
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t145] afterCommit of a joined store.transaction never runs once the open transaction was given up', async () => {
      const { database, collection, dispose } = await open(`after2_${String(Date.now())}`, 3000);
      const { store } = collection;
      try {
        const undo = new TypeError('undo');
        const ended = Promise.withResolvers<undefined>();
        let hasRun = false;
        let joined: Promise<unknown> = Promise.resolve();
        const error = await testTool.rejectionOf(
          database.transaction(() => {
            joined = store
              .transaction(async (tx) => {
                await tx.insert(collection, 'a', { n: 1 });
                await ended.promise;
                tx.afterCommit(() => {
                  hasRun = true;
                });
              })
              .catch((e: unknown) => e);
            return testTool.settle(100).then(() => Promise.reject(undo));
          }),
        );
        assert.equal(error, undo);
        ended.resolve(undefined);
        const late = await joined;
        assert.equal(hasRun, false);
        assert.ok(late instanceof DeveloperError, String(late));
        assert.equal(await collection.get('a'), undefined);
      } finally {
        await dispose();
      }
    }, 30_000);

    test('[record-t146] a store first used inside the open transaction knows it: its writes, savepoints, hooks and records outside it', async () => {
      const run = await open(`lazy_${String(Date.now())}`, 3000);
      const { database, collection, dispose } = run;
      const { store } = collection;
      const undo = new TypeError('undo');
      try {
        const leases = await define(run, 'leases', { shouldJoinTransaction: false });
        /** Lets go of the connection, as before the first use of an application's store. */
        const forget = async (): Promise<void> => {
          await store.close();
          connections.$testReset();
          connections.register({
            area: 'record-store',
            name: store.name,
            open: (signal) => store.connect(signal),
            unavailable: () => new TypeError('down'),
          });
        };
        /** Rolls back a transaction that is the first to use the store. */
        const first = async (work: () => Promise<unknown>): Promise<void> => {
          await forget();
          assert.equal(store.isConnected, false);
          const error = await testTool.rejectionOf(
            database.transaction(async () => {
              assert.equal(store.isInTransaction, true);
              await work();
              throw undo;
            }),
          );
          assert.equal(error, undo);
          await testTool.settle(200);
        };
        await first(() =>
          Promise.all([
            Promise.reject(undo),
            collection.insert('a', { n: 1 }),
            collection.upsert('b', { n: 1 }),
          ]),
        );
        const ran: string[] = [];
        await first(async () => {
          store.afterCommit(() => ran.push('store'));
          await store.transaction(async (tx) => {
            await tx.insert(collection, 'c', { n: 1 });
            tx.afterCommit(() => ran.push('tx'));
          });
        });
        await first(() => leases.insertIfAbsent('lease', { n: 1 }));
        await forget();
        await database.transaction(async () => {
          const failed = store.savepoint(async () => {
            await collection.insert('d', { n: 1 });
            throw undo;
          });
          assert.equal(await testTool.rejectionOf(failed), undo);
          await collection.insert('kept', { n: 1 });
        });
        const kept = await collection.getMany(['a', 'b', 'c', 'd', 'kept']);
        assert.deepEqual(
          kept.flatMap((r) => (r === undefined ? [] : [r.key])),
          ['kept'],
        );
        assert.deepEqual(ran, []);
        assert.deepEqual((await leases.get('lease'))?.value, { n: 1 });
      } finally {
        connections.$testReset();
        await store.connect();
        await dispose();
      }
    }, 30_000);

    test('[record-t147] a write beside a long insertMany waits for its end, without a limit', async () => {
      const run = await open(`long_${String(Date.now())}`, 3000);
      const { database, collection, dispose } = run;
      Object.defineProperty(collection.store, 'savepointWaitMs', { value: 20 });
      try {
        const records = await define(run, 'long');
        const entries = Array.from({ length: 300 }, (_v, n) => ({
          key: `k${String(n)}`,
          value: { n },
        }));
        await database.transaction(() =>
          Promise.all([records.insertMany(entries), collection.insert('beside', { n: 1 })]),
        );
        assert.equal(await records.collection.count(), 300);
        assert.deepEqual((await collection.get('beside'))?.value, { n: 1 });
      } finally {
        await dispose();
      }
    }, 30_000);

    // The installed `@leyyo/sql` may not tell the outermost transaction yet.
    test.runIf('rootTransaction' in driver.prototype)(
      '[record-t141] what the open transaction wrote is known in its plain savepoints, and what they wrote after them',
      async () => {
        const { database, collection, dispose } = await open(`root_${String(Date.now())}`, 3000);
        const increment = (): Promise<unknown> =>
          Promise.race([
            collection.increment('ids').then(
              () => 'counted',
              (e: unknown) => (e instanceof DeveloperError ? e.code : e),
            ),
            testTool.settle(2000).then(() => 'waited'),
          ]);
        const refused = 'leyyo.record.sql.counter-in-transaction';
        try {
          const inside = await database.transaction(async () => {
            await collection.upsert('ids', { value: 5 });
            return database.savepoint(increment);
          });
          const after = await database.transaction(async () => {
            await database.savepoint(() => collection.upsert('ids', { value: 6 }));
            return increment();
          });
          assert.deepEqual([inside, after], [refused, refused]);
        } finally {
          await dispose();
        }
      },
      30_000,
    );
  });
}
