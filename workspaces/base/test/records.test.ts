import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConflictError, DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import {
  recordStores,
  StoreAbortedError,
  StoreExistsError,
  type StoreDurability,
  type StoreRecordCapabilities,
} from '@leyyo/record';
import { MemoryRecordStore, MemoryStoreSetup } from '@leyyo/record/testing';
import { DocumentRecordStore, DocumentRecordStoreSetup } from '@leyyo/record-document';
import type { DocumentRecordStoreOptions } from '@leyyo/record-document';
import { CouchbaseRecordStore } from '@leyyo/record-couchbase';
import { MongoRecordStore } from '@leyyo/record-mongodb';
import { MssqlRecordStore } from '@leyyo/record-mssql';
import { MysqlRecordStore } from '@leyyo/record-mysql';
import { OracleRecordStore } from '@leyyo/record-oracle';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import { RecordCollection, RecordConflictError, RecordsConfig } from '@leyyo/record';
import { recordCollectionSuite } from '@leyyo/record-testing';

/** The adapter on the memory document store, as the database adapters are on theirs. */
class MemoryDocumentAdapter extends DocumentRecordStore<DocumentMemory> {
  static create(name?: string): DocumentRecordStoreSetup<MemoryDocumentAdapter, DocumentMemory> {
    return new DocumentRecordStoreSetup(name, (o, n) => new MemoryDocumentAdapter(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<DocumentRecordStoreOptions<DocumentMemory>>>,
  ) {
    super('memory', name, options.store, DocumentMemory);
  }

  /** The memory document store reads the process clock. */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'native' };
  }

  protected override readClock(): Promise<number> {
    return Promise.resolve(Date.now());
  }
}

/** A memory store that stands for one without claims (ClickHouse). */
class NoClaimStore extends MemoryRecordStore {
  static override create(name?: string): MemoryStoreSetup {
    return new MemoryStoreSetup(name, (_o, n) => new NoClaimStore(n, true, false, Date.now));
  }

  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'none', expire: 'fallback', clock: 'native' };
  }
}

/** A memory store that stands for one that may lose its records (a cache without disk). */
class EphemeralStore extends MemoryRecordStore {
  static override create(name?: string): MemoryStoreSetup {
    return new MemoryStoreSetup(name, (_o, n) => new EphemeralStore(n, true, false, Date.now));
  }

  override get durability(): StoreDurability {
    return 'ephemeral';
  }
}

describe('on the memory store', () => {
  recordCollectionSuite(async (name) => {
    const store = MemoryRecordStore.create(name.replaceAll('_', '-')).attach();
    await store.connect();
    return { store };
  });
});

test('[record-t3] a raw transaction cannot write a collection of another record store', async () => {
  const first = MemoryRecordStore.create('first-tx').attach();
  const second = MemoryRecordStore.create('second-tx').attach();
  await Promise.all([first.connect(), second.connect()]);
  try {
    const foreign = second.collection('orders');
    await assert.rejects(
      first.transaction((tx) => tx.insert(foreign, 'a', { n: 1 })),
      {
        code: 'leyyo.record.store.foreign-collection',
      },
    );
    assert.equal(await foreign.get('a'), undefined);
  } finally {
    await Promise.all([first.close(), second.close()]);
    recordStores.$testReset();
  }
});

describe('on the memory store with a strict schema', () => {
  // Tables and indexes exist only once made, as on a database, so the start's check runs.
  recordCollectionSuite(async (name) => {
    const store = MemoryRecordStore.create(name.replaceAll('_', '-')).strictSchema(true).attach();
    await store.connect();
    return { store };
  });
});

describe('on the memory document store', () => {
  recordCollectionSuite(async (name) => {
    documents.$testReset();
    const prefix = name.replaceAll('_', '-');
    const document = DocumentMemory.create(`${prefix}-doc`).configure({}).attach();
    const store = MemoryDocumentAdapter.create(prefix).store(document).attach();
    await store.connect();
    return {
      store,
      dispose: async () => {
        await document.close();
        documents.$testReset();
      },
    };
  });
});

describe('definitions', () => {
  beforeEach(() => {
    config.load({ sources: [testTool.source({})] });
  });

  afterEach(() => {
    recordStores.$testReset();
    config.$testReset();
  });

  const open = async (setup = MemoryRecordStore.create()): Promise<void> => {
    const store = setup.attach();
    await store.connect();
  };

  test('[entity-t744] a write the database stops as a deadlock runs again: the insert reads again, update and remove write again', async () => {
    await open();
    const records = RecordCollection.define<{ n: number }>({ namespace: 'locked', name: 'jobs' });
    const collection = records.collection;
    const deadlock = (): StoreAbortedError =>
      new StoreAbortedError({ connection: 'main', driver: 'memory', collection: 'jobs' });
    const insert = collection.insert.bind(collection);
    const inserts = vi
      .spyOn(collection, 'insert')
      .mockImplementationOnce(() => Promise.reject(deadlock()))
      .mockImplementation(insert);
    const first = await records.insertIfAbsent('a', { n: 1 });
    assert.equal(first.isInserted, true);
    assert.equal(inserts.mock.calls.length, 2);
    const replace = collection.replace.bind(collection);
    const replaces = vi
      .spyOn(collection, 'replace')
      .mockImplementationOnce(() => Promise.reject(deadlock()))
      .mockImplementation(replace);
    const updated = await records.update('a', { n: 2 }, first.record.revision);
    assert.equal(replaces.mock.calls.length, 2);
    // A stale revision stays a conflict, never a retry.
    await assert.rejects(records.update('a', { n: 3 }, first.record.revision), RecordConflictError);
    assert.equal(replaces.mock.calls.length, 3);
    const remove = collection.remove.bind(collection);
    const removes = vi
      .spyOn(collection, 'remove')
      .mockImplementationOnce(() => Promise.reject(deadlock()))
      .mockImplementation(remove);
    await records.remove('a', updated.revision);
    assert.equal(removes.mock.calls.length, 2);
    assert.equal(await records.get('a'), undefined);
    // Another conflict of a driver is no abort: it comes out at once.
    inserts.mockImplementationOnce(() => Promise.reject(new ConflictError({ key: 'b' })));
    await assert.rejects(records.insertIfAbsent('b', { n: 1 }), ConflictError);
    assert.equal(inserts.mock.calls.length, 3);
    // Three deadlocks in a row: the last one is thrown.
    inserts.mockImplementation(() => Promise.reject(deadlock()));
    await assert.rejects(records.insertIfAbsent('b', { n: 1 }), StoreAbortedError);
    assert.equal(inserts.mock.calls.length, 6);
  });

  test('[record-t108] insertMany in a transaction runs again after a deadlock or a key another writer took meanwhile, and ends as a RecordConflictError', async () => {
    await open();
    const records = RecordCollection.define<{ n: number }>({ namespace: 'locked', name: 'many' });
    const store = records.collection.store;
    const own = { connection: 'main', driver: 'memory', collection: 'many' };
    const transaction = store.transaction.bind(store);
    const runs = vi
      .spyOn(store, 'transaction')
      .mockImplementationOnce(() => Promise.reject(new StoreAbortedError(own)))
      .mockImplementationOnce(() => Promise.reject(new StoreExistsError({ ...own, key: 'a' })))
      .mockImplementation(transaction);
    const out = await records.insertMany([{ key: 'a', value: { n: 1 } }]);
    assert.deepEqual(
      out.map((i) => i.isInserted),
      [true],
    );
    assert.equal(runs.mock.calls.length, 3);
    // A taken value of a unique index stays taken: it comes out at once.
    const taken = new StoreExistsError({ ...own, key: 'b', index: 'ix_many_n' });
    runs.mockImplementation(() => Promise.reject(taken));
    await assert.rejects(records.insertMany([{ key: 'b', value: { n: 1 } }]), StoreExistsError);
    assert.equal(runs.mock.calls.length, 4);
    // Races lost to the end: the documented class, the database's abort as its cause.
    runs.mockImplementation(() => Promise.reject(new StoreAbortedError(own)));
    await assert.rejects(
      records.insertMany([{ key: 'b', value: { n: 1 } }]),
      (e: unknown) => e instanceof RecordConflictError && e.$causes[0] instanceof StoreAbortedError,
    );
    assert.equal(runs.mock.calls.length, 14);
    // The caller's own transaction still runs once.
    await assert.rejects(
      records.transaction(() => Promise.resolve()),
      StoreAbortedError,
    );
    assert.equal(runs.mock.calls.length, 15);
  });

  test('[entity-t702] names are snake_case and fit 63 characters with the prefix, else a developer error at definition', () => {
    const codeOf = (call: () => unknown): unknown => {
      try {
        call();
      } catch (e) {
        return e instanceof DeveloperError ? e.message : e;
      }
      return undefined;
    };
    assert.match(
      String(codeOf(() => RecordCollection.define({ namespace: 'Delayed', name: 'jobs' }))),
      /snake_case/,
    );
    assert.match(
      String(codeOf(() => RecordCollection.define({ namespace: 'delayed', name: 'x'.repeat(60) }))),
      /63/,
    );
    // The index name counts too: ix_leyyo_delayed_jobs_{index}.
    assert.match(
      String(
        codeOf(() =>
          RecordCollection.define({
            namespace: 'delayed',
            name: 'jobs',
            indexes: [{ name: 'i'.repeat(45), fields: ['a'] }],
          }),
        ),
      ),
      /63/,
    );
    assert.throws(
      () =>
        RecordCollection.define({
          namespace: 'delayed',
          name: 'jobs',
          ttl: 'expiresAt',
          indexes: [{ name: 'ttl', fields: ['a'] }],
        }),
      DeveloperError,
    );
    assert.equal(
      RecordCollection.define({ namespace: 'delayed', name: 'jobs' }).table,
      'leyyo_delayed_jobs',
    );
  });

  test('[entity-t703] the prefix comes from RECORD_TABLE_PREFIX; one that is not snake_case stops the start', async () => {
    await open();
    config.$testSet(RecordsConfig, { tablePrefix: 'acme_' });
    const jobs = RecordCollection.define({ namespace: 'delayed', name: 'jobs' });
    await jobs.start();
    assert.equal(jobs.collection.name, 'acme_delayed_jobs');
    config.$testSet(RecordsConfig, { tablePrefix: '' });
    assert.equal(
      RecordCollection.define({ namespace: 'delayed', name: 'jobs' }).table,
      'delayed_jobs',
    );
    config.$testSet(RecordsConfig, { tablePrefix: 'Acme-' });
    const wrong = RecordCollection.define({ namespace: 'delayed', name: 'jobs' });
    const error = await testTool.rejectionOf(wrong.start());
    assert.ok(error instanceof DeveloperError);
    assert.match(error.message, /prefix/);
  });

  test('[entity-t704] a store without a capability the collection needs stops the start, naming it', async () => {
    await open(NoClaimStore.create());
    const plain = RecordCollection.define({ namespace: 'plain', name: 'items', ttl: 'expiresAt' });
    await plain.start();
    const jobs = RecordCollection.define({
      namespace: 'delayed',
      name: 'jobs',
      claims: { due: 'dueAt', token: 'claim', until: 'claimUntil' },
    });
    const error = await testTool.rejectionOf(jobs.start());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.params['capability'], 'claimDue');
    assert.match(error.message, /claimDue/);
  });

  test('[record-t8] a collection that must keep its records refuses an ephemeral store; one that may lose them takes it', async () => {
    await open(EphemeralStore.create());
    const jobs = RecordCollection.define({ namespace: 'delayed', name: 'jobs' });
    const error = await testTool.rejectionOf(jobs.start());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.message.includes('may lose its records'), true);
    testMatch.like(error.params, {
      connection: 'main',
      driver: 'memory',
      collection: 'delayed.jobs',
    });
    const locks = RecordCollection.define({
      namespace: 'lock',
      name: 'leases',
      durability: 'ephemeral',
    });
    await locks.start();
    assert.equal((await locks.insertIfAbsent('a', { n: 1 })).isInserted, true);
  });

  test('[entity-t705] queries only on indexes and within a limit; claims and expiry only when defined', async () => {
    await open();
    const items = RecordCollection.define({
      namespace: 'plain',
      name: 'items',
      indexes: [{ name: 'state', fields: ['state'] }],
    });
    await assert.rejects(
      items.find({ where: [{ path: 'owner', op: 'eq', values: ['u'] }], limit: 10 }),
      (e: unknown) => e instanceof DeveloperError && e.message.includes('owner'),
    );
    await assert.rejects(
      items.find({ orderBy: [{ path: 'owner', direction: 'asc' }], limit: 10 }),
      DeveloperError,
    );
    await assert.rejects(items.find({ limit: 0 }), DeveloperError);
    await assert.rejects(items.find({ limit: 1001 }), DeveloperError);
    await assert.rejects(items.claimDue({ limit: 1, leaseMs: 1_000 }), /no claims/);
    await assert.rejects(items.expire(), /no TTL/);
    assert.deepEqual(
      await items.find({ where: [{ path: 'state', op: 'eq', values: ['x'] }], limit: 5 }),
      [],
    );
  });

  test('[entity-t706] a claim of the store takes a limit in range, a token, three paths and an until after now', async () => {
    await open();
    const collection = recordStores.get().collection('items');
    const paths = { due: 'dueAt', token: 'claim', until: 'claimUntil' };
    const good = { paths, now: 10, token: 't', until: 20, limit: 1 };
    assert.deepEqual(await collection.claimDue(good), []);
    for (const bad of [
      { ...good, limit: 0 },
      { ...good, limit: 1001 },
      { ...good, token: '' },
      { ...good, until: 10 },
      { ...good, paths: { ...paths, until: 'claim' } },
    ]) {
      await assert.rejects(collection.claimDue(bad), DeveloperError);
    }
    await assert.rejects(collection.expire('__proto__', 1), DeveloperError);
  });

  test('[entity-t707] keeps the offset to the store clock for clockRefreshMs, and reads it every time with 0', async () => {
    let at = 1_000_000;
    let reads = 0;
    await open(
      MemoryRecordStore.create().clock(() => {
        reads++;
        return at;
      }),
    );
    const cached = RecordCollection.define({
      namespace: 'clock',
      name: 'cached',
      ttl: 'expiresAt',
    });
    const first = await cached.now();
    assert.equal(first, 1_000_000);
    at = 5_000_000;
    const second = await cached.now();
    assert.equal(reads, 1);
    // The process clock moved on from the offset, not the store's.
    assert.ok(second >= first && second < first + 60_000);
    const exact = RecordCollection.define({
      namespace: 'clock',
      name: 'exact',
      ttl: 'expiresAt',
      clockRefreshMs: 0,
    });
    assert.equal(await exact.now(), 5_000_000);
    at = 6_000_000;
    assert.equal(await exact.now(), 6_000_000);
    assert.equal(reads, 3);
  });

  test("[record-t117] a step of the pod's wall clock moves neither `now` nor a TTL; the store's clock is read again", async () => {
    let at = 1_000_000;
    let reads = 0;
    await open(
      MemoryRecordStore.create().clock(() => {
        reads++;
        return at;
      }),
    );
    const records = RecordCollection.define<{ expiresAt: number }>({
      namespace: 'clock',
      name: 'stepped',
      ttl: 'expiresAt',
    });
    await records.now();
    await records.insertIfAbsent('a', { expiresAt: at + 30_000 });
    const wallNow = Date.now.bind(Date);
    let stepMs = 60_000;
    const wall = vi.spyOn(Date, 'now').mockImplementation(() => wallNow() + stepMs);
    try {
      // Forward: the record has 30 s left by the store's clock.
      assert.notEqual(await records.get('a'), undefined);
      assert.equal(reads, 2);
      // Back: the TTL passed by the store's clock.
      stepMs = -60_000;
      at += 31_000;
      assert.equal(await records.get('a'), undefined);
      assert.equal(reads, 3);
    } finally {
      wall.mockRestore();
    }
  });

  test('[record-t118] insertMany answers in the order of its entries, and the first of two entries of one key is the one written', async () => {
    await open(MemoryRecordStore.create());
    const records = RecordCollection.define<{ n: number }>({ namespace: 'many', name: 'order' });
    const done = await records.insertMany([
      { key: 'c', value: { n: 1 } },
      { key: 'a', value: { n: 2 } },
      { key: 'c', value: { n: 3 } },
      { key: 'b', value: { n: 4 } },
    ]);
    assert.deepEqual(
      done.map((d) => [d.isInserted, d.value.n]),
      [
        [true, 1],
        [true, 2],
        [false, 1],
        [true, 4],
      ],
    );
  });

  test('[entity-t708] the adapters say how they give each capability', () => {
    const modes = (store: { readonly recordCapabilities: StoreRecordCapabilities }): string =>
      Object.values(store.recordCapabilities).join(',');
    assert.equal(modes(PostgresRecordStore.create('pg').attach()), 'native,native,native');
    assert.equal(modes(MysqlRecordStore.create('my').attach()), 'native,native,native');
    assert.equal(modes(MongoRecordStore.create('mongo').attach()), 'fallback,fallback,native');
    assert.equal(modes(CouchbaseRecordStore.create('cb').attach()), 'fallback,fallback,native');
    assert.equal(modes(MemoryRecordStore.create('mem').attach()), 'fallback,fallback,native');
  });

  test('[entity-t709] SQL Server claims with READPAST and Oracle with the CAS loop', () => {
    const mssql = MssqlRecordStore.create('ms').attach();
    assert.equal(Object.values(mssql.recordCapabilities).join(','), 'native,native,native');
    const statement = mssql.dialect.claimable?.({
      columns: 'd.[key]',
      table: '[t]',
      from: '',
      where: '1 = 1',
      order: 'x ASC',
      limit: 5,
    });
    assert.match(statement ?? '', /^SELECT TOP \(5\) .* WITH \(UPDLOCK, READPAST, ROWLOCK\)/);
    assert.match(mssql.dialect.deleteWhere('[t]', '1 = 1'), /^DELETE d FROM \[t\] d/);
    // The joins of the paths a condition reads come with the DELETE, as with a SELECT.
    assert.equal(
      mssql.dialect.deleteWhere('[t]', 'j0.v <= 1', ' OUTER APPLY (SELECT 1 AS v) j0'),
      'DELETE d FROM [t] d OUTER APPLY (SELECT 1 AS v) j0 WHERE j0.v <= 1',
    );
    const oracle = OracleRecordStore.create('ora').attach();
    assert.equal(oracle.dialect.hasSkipLocked, false);
    assert.equal('claimable' in oracle.dialect, false);
    assert.equal(Object.values(oracle.recordCapabilities).join(','), 'fallback,native,native');
  });

  test('[entity-t733] each SQL database checks the table and its indexes in its own catalog, in the schema or the default one', () => {
    const of = (dialect: {
      readonly schemaQuery?: (table: string, name: string, schema: string | undefined) => string;
    }): ((schema?: string) => string) => {
      return (schema) => dialect.schemaQuery?.('[t]', 'leyyo_a_b', schema) ?? '';
    };
    const pg = of(PostgresRecordStore.create('pg').attach().dialect);
    assert.match(pg('sales'), /pg_class .* n\.nspname = 'sales' AND c\.relname = 'leyyo_a_b'/);
    assert.match(pg('sales'), /pg_index/);
    assert.match(pg(), /current_schema\(\)/);
    const my = of(MysqlRecordStore.create('my').attach().dialect);
    assert.match(my('db1'), /information_schema\.TABLES WHERE TABLE_SCHEMA = 'db1'/);
    assert.match(my(), /information_schema\.STATISTICS WHERE TABLE_SCHEMA = DATABASE\(\)/);
    const ms = of(MssqlRecordStore.create('ms').attach().dialect);
    assert.match(ms(), /sys\.tables t WHERE t\.object_id = OBJECT_ID\(N'\[t\]'\)/);
    assert.match(ms(), /sys\.indexes/);
    const ora = of(OracleRecordStore.create('ora').attach().dialect);
    assert.match(ora('SALES'), /all_tables WHERE owner = 'SALES' AND table_name = 'leyyo_a_b'/);
    assert.match(ora(), /SYS_CONTEXT\('USERENV', 'CURRENT_SCHEMA'\)/);
  });
});
