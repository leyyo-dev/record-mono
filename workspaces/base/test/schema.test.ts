import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  DeveloperError,
  developerWarnings,
  MultipleError,
  SchemaConfig,
  schemaSteps,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { recordStores, type StoreCollection } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { PostgresRecordStore } from '@leyyo/record-postgres';
import { RecordCollection, RecordsConfig } from '@leyyo/record';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';

const SERVER_MS = 120_000;
const CLAIMS = { due: 'dueAt', token: 'claim', until: 'claimUntil' } as const;

/** Opens a memory store whose tables and indexes exist only once made, as on a database. */
const strictStore = async (name: string): Promise<void> => {
  const store = MemoryRecordStore.create(name).strictSchema(true).attach();
  await store.connect();
};

/** What `run` writes to stdout. */
const printed = async (args: readonly string[]): Promise<string> => {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await schemaSteps.run(args);
  } finally {
    spy.mockRestore();
  }
  return lines.join('');
};

/** Whether a collection and the named indexes exist. */
const isMade = async (
  collection: StoreCollection,
  indexes: readonly string[],
): Promise<boolean> => {
  const state = await collection.inspect();
  return state?.hasCollection === true && indexes.every((i) => state.indexes.includes(i));
};

describe('schema steps', () => {
  beforeEach(() => {
    config.load({ sources: [testTool.source({})] });
  });

  afterEach(async () => {
    for (const store of recordStores.list()) {
      await store.close();
    }
    recordStores.$testReset();
    config.$testReset();
  });

  test('[entity-t734] a collection joins the step records.{namespace}.{store} once, also when defined again by a second store', () => {
    const first = RecordCollection.define({ namespace: 'twice_used', name: 'jobs' });
    const again = RecordCollection.define({
      namespace: 'twice_used',
      name: 'jobs',
      indexes: [{ name: 'state', fields: ['state'] }],
    });
    RecordCollection.define({ namespace: 'twice_used', name: 'refs' });
    RecordCollection.define({ namespace: 'twice_used', name: 'jobs', store: 'audit' });
    const names = schemaSteps.list().map((s) => s.name);
    assert.equal(names.filter((n) => n === 'records.twice-used.main').length, 1);
    assert.equal(names.filter((n) => n === 'records.twice-used.audit').length, 1);
    const step = schemaSteps.list().find((s) => s.name === 'records.twice-used.main');
    // The later definition replaced the first: one line per table.
    assert.deepEqual(step?.plan(), [again.plan(), 'collection leyyo_twice_used_refs']);
    assert.notEqual(first, again);
    // After the steps were forgotten (a test), a definition adds its step again.
    schemaSteps.$testReset();
    RecordCollection.define({ namespace: 'twice_used', name: 'jobs' });
    assert.ok(schemaSteps.list().some((s) => s.name === 'records.twice-used.main'));
    const wrong = testTool.codeOf(() =>
      RecordCollection.define({ namespace: 'twice_used', name: 'jobs', store: 'Main' }),
    );
    assert.equal(wrong, 'leyyo.record.invalid-store');
  });

  test('[entity-t735] core.schema makes the tables and indexes of the defined collections, with the prefix of the loaded config', async () => {
    await strictStore('main');
    const jobs = RecordCollection.define({
      namespace: 'made',
      name: 'jobs',
      ttl: 'expiresAt',
      claims: CLAIMS,
      indexes: [{ name: 'state', fields: ['state'] }],
    });
    const refs = RecordCollection.define({ namespace: 'made', name: 'refs' });
    // Read when the step runs, not at definition.
    config.$testSet(RecordsConfig, { tablePrefix: 'acme_' });
    await jobs.start({ shouldCheck: false });
    await refs.start({ shouldCheck: false });
    assert.equal(await jobs.collection.inspect().then((s) => s?.hasCollection), false);
    const out = await printed(['--step', 'records.made.main']);
    assert.equal(out, 'records.made.main: ensured\n');
    assert.ok(
      await isMade(jobs.collection, [
        'ix_acme_made_jobs_state',
        'ix_acme_made_jobs_ttl',
        'ix_acme_made_jobs_due',
      ]),
    );
    assert.ok(await isMade(refs.collection, []));
    assert.equal(refs.collection.name, 'acme_made_refs');
    // A strict start passes now.
    config.$testSet(SchemaConfig, { onStart: false });
    await jobs.start();
    await refs.start();
  });

  test('[entity-t736] --dry-run prints the plan of each collection and makes nothing', async () => {
    await strictStore('main');
    const jobs = RecordCollection.define({
      namespace: 'planned',
      name: 'jobs',
      claims: CLAIMS,
      indexes: [
        { name: 'parked', fields: ['state', 'parkedMs'] },
        { name: 'code', fields: ['code'], unique: true },
        { name: 'open', fields: ['state'], where: [{ path: 'state', op: 'eq', values: ['open'] }] },
      ],
    });
    RecordCollection.define({ namespace: 'planned', name: 'refs' });
    const out = await printed(['--dry-run', '--step', 'records.planned.main']);
    assert.equal(
      out,
      [
        'records.planned.main --dry-run: would run 2 statements',
        '  collection leyyo_planned_jobs, index ix_leyyo_planned_jobs_parked (state, parkedMs), unique index ix_leyyo_planned_jobs_code (code), index ix_leyyo_planned_jobs_open (state) partial, index ix_leyyo_planned_jobs_due (dueAt)',
        '  collection leyyo_planned_refs',
        '',
      ].join('\n'),
    );
    await jobs.start({ shouldCheck: false });
    assert.equal((await jobs.collection.inspect())?.hasCollection, false);
  });

  test('[record-t72] a start names the indexes of an older definition as a developer warning and goes on; it drops and makes nothing', async () => {
    await strictStore('main');
    const jobs = RecordCollection.define({
      namespace: 'changed',
      name: 'jobs',
      indexes: [{ name: 'state', fields: ['state', 'n'] }],
    });
    await jobs.ensure();
    const name = `ix_${jobs.table}_state`;
    // The store finds the index made with an older definition (as a SQL store reads it of its
    // catalog).
    const inspect = vi
      .spyOn(jobs.collection, 'inspect')
      .mockResolvedValue({ hasCollection: true, indexes: [name], changed: [name] });
    const ensureIndex = vi.spyOn(jobs.collection, 'ensureIndex');
    const warn = vi.spyOn(developerWarnings, 'warn');
    try {
      config.$testSet(SchemaConfig, { onStart: false });
      await jobs.start();
      // The store is asked with the indexes of the collection, so it can compare the definitions.
      assert.deepEqual(inspect.mock.calls[0]?.[0], [{ name, fields: ['state', 'n'] }]);
      assert.equal(warn.mock.calls.length, 1);
      const [key, message, params] = warn.mock.calls[0] ?? [];
      assert.equal(key, 'leyyo.record.changed.index');
      assert.match(String(message), new RegExp(name));
      assert.deepEqual(params?.['indexes'], [name]);
      assert.match(String(params['fix']), /records\.changed\.main/);
      assert.equal(ensureIndex.mock.calls.length, 0);
      // A store that names none warns of nothing.
      inspect.mockResolvedValue({ hasCollection: true, indexes: [name], changed: [] });
      await jobs.start();
      assert.equal(warn.mock.calls.length, 1);
    } finally {
      warn.mockRestore();
      ensureIndex.mockRestore();
      inspect.mockRestore();
      developerWarnings.$testReset();
    }
  });

  test('[entity-t737] a start makes the table and indexes where schemaSteps.isOnStart says so, else stays strict', async () => {
    await strictStore('main');
    config.$testSet(SchemaConfig, { onStart: false });
    const strict = RecordCollection.define({
      namespace: 'on_start',
      name: 'strict',
      indexes: [{ name: 'state', fields: ['state'] }],
    });
    const error = await testTool.rejectionOf(strict.start());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.record.missing-collection');
    assert.match(String(error.params['fix']), /records\.on-start\.main/);
    assert.equal((await strict.collection.inspect())?.hasCollection, false);
    // The default of a test run (DEPLOY_ENV or NODE_ENV test) makes them.
    config.$testSet(SchemaConfig, {});
    assert.equal(schemaSteps.isOnStart(), true);
    const made = RecordCollection.define({
      namespace: 'on_start',
      name: 'made',
      indexes: [{ name: 'state', fields: ['state'] }],
    });
    await made.start();
    assert.ok(await isMade(made.collection, ['ix_leyyo_on_start_made_state']));
    // Without the check the start neither makes nor checks, as before.
    const unchecked = RecordCollection.define({ namespace: 'on_start', name: 'unchecked' });
    await unchecked.start({ shouldCheck: false });
    assert.equal((await unchecked.collection.inspect())?.hasCollection, false);
  });

  test('[entity-t740] a feature key of its own false keeps the start from making the table; unset falls back to SCHEMA_ON_START', async () => {
    await strictStore('main');
    let own: boolean | undefined = false;
    const records = RecordCollection.define({
      namespace: 'own_key',
      name: 'jobs',
      indexes: [{ name: 'state', fields: ['state'] }],
      schemaOnStart: () => own,
    });
    // A test run makes the schema at start by default; the feature's false wins.
    config.$testSet(SchemaConfig, {});
    assert.equal(schemaSteps.isOnStart(), true);
    const error = await testTool.rejectionOf(records.start());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.record.missing-collection');
    assert.equal((await records.collection.inspect())?.hasCollection, false);
    // Unset: SCHEMA_ON_START decides, off here.
    own = undefined;
    config.$testSet(SchemaConfig, { onStart: false });
    assert.equal(
      await testTool.rejectionCodeOf(records.start()),
      'leyyo.record.missing-collection',
    );
    // Unset with the default of a test run: made.
    config.$testSet(SchemaConfig, {});
    await records.start();
    assert.ok(await isMade(records.collection, ['ix_leyyo_own_key_jobs_state']));
    // The feature's true makes it where SCHEMA_ON_START is off.
    own = true;
    config.$testSet(SchemaConfig, { onStart: false });
    const other = RecordCollection.define({
      namespace: 'own_key',
      name: 'refs',
      schemaOnStart: () => own,
    });
    await other.start();
    assert.equal((await other.collection.inspect())?.hasCollection, true);
  });

  test('[entity-t738] the step runs a failed ensure again, up to 3 tries, and throws a developer error at once', async () => {
    await strictStore('main');
    const records = RecordCollection.define({ namespace: 'raced', name: 'jobs' });
    const collection = records.collection;
    const ensure = collection.ensureCollection.bind(collection);
    let calls = 0;
    const raced = vi.spyOn(collection, 'ensureCollection').mockImplementation(async () => {
      calls++;
      if (calls < 3) {
        throw new Error(
          'duplicate key value violates unique constraint "pg_type_typname_nsp_index"',
        );
      }
      await ensure();
    });
    await printed(['--step', 'records.raced.main']);
    assert.equal(calls, 3);
    assert.ok(await isMade(collection, []));
    calls = -10;
    await assert.rejects(printed(['--step', 'records.raced.main']), /pg_type_typname_nsp_index/);
    assert.equal(calls, -7);
    let developer = 0;
    raced.mockImplementation(() => {
      developer++;
      return Promise.reject(new DeveloperError('leyyo.test.broken', 'broken', {}));
    });
    await assert.rejects(printed(['--step', 'records.raced.main']), DeveloperError);
    assert.equal(developer, 1);
  });
});

describe('ensure', () => {
  beforeEach(() => {
    config.load({ sources: [testTool.source({})] });
  });

  afterEach(async () => {
    for (const store of recordStores.list()) {
      await store.close();
    }
    recordStores.$testReset();
    config.$testReset();
  });

  test('[entity-t743] ensure runs again by itself after a race of pods on the catalog, up to 3 tries', async () => {
    await strictStore('main');
    const records = RecordCollection.define({ namespace: 'raced_alone', name: 'jobs' });
    const collection = records.collection;
    const ensure = collection.ensureCollection.bind(collection);
    let calls = 0;
    const raced = vi.spyOn(collection, 'ensureCollection').mockImplementation(async () => {
      calls++;
      if (calls < 3) {
        throw new Error('type "leyyo_raced_alone_jobs" already exists');
      }
      await ensure();
    });
    await records.ensure();
    assert.equal(calls, 3);
    assert.ok(await isMade(collection, []));
    raced.mockImplementation(() => Promise.reject(new Error('permission denied')));
    calls = 0;
    await assert.rejects(records.ensure(), /permission denied/);
    assert.equal(raced.mock.calls.length, 6);
  });

  test('[record-t100] the indexes are asked for at once where the store takes that, else one after the other', async () => {
    const most = async (hasConcurrentIndexes: boolean): Promise<number> => {
      const store = MemoryRecordStore.create(`at-once-${String(hasConcurrentIndexes)}`).attach();
      await store.connect();
      const capabilities = { ...store.capabilities, hasConcurrentIndexes };
      vi.spyOn(store, 'capabilities', 'get').mockReturnValue(capabilities);
      const collection = store.collection('jobs');
      let running = 0;
      let seen = 0;
      vi.spyOn(collection, 'ensureIndex').mockImplementation(async () => {
        running++;
        seen = Math.max(seen, running);
        await Promise.resolve();
        running--;
      });
      const indexes = ['a', 'b', 'c'].map((f) => ({ name: `ix_${f}`, fields: [f] }));
      await collection.ensureIndexes(indexes);
      return seen;
    };
    assert.equal(await most(false), 1);
    assert.equal(await most(true), 3);
  });

  test('[record-t101] made at once, a failed index stops no other; a developer error comes first, several errors together', async () => {
    const store = MemoryRecordStore.create('main').attach();
    await store.connect();
    const capabilities = { ...store.capabilities, hasConcurrentIndexes: true };
    vi.spyOn(store, 'capabilities', 'get').mockReturnValue(capabilities);
    const collection = store.collection('jobs');
    const failures = new Map<string, Error>();
    const made: string[] = [];
    vi.spyOn(collection, 'ensureIndex').mockImplementation(async (index) => {
      await Promise.resolve();
      const failure = failures.get(index.name);
      if (failure !== undefined) {
        throw failure;
      }
      made.push(index.name);
    });
    const ensure = (): Promise<void> =>
      collection.ensureIndexes(['a', 'b', 'c'].map((name) => ({ name, fields: [name] })));
    const single = new Error('busy');
    failures.set('a', single);
    await assert.rejects(ensure(), (e) => e === single);
    assert.deepEqual(made, ['b', 'c']);
    failures.set('b', new Error('busy too'));
    await assert.rejects(ensure(), MultipleError);
    const broken = new DeveloperError('leyyo.test.broken', 'broken', {});
    failures.set('c', broken);
    await assert.rejects(ensure(), (e) => e === broken);
  });
});

describe.skipIf(testTool.envOf('SQL_POSTGRES')['host'] === undefined)(
  'schema steps on postgres',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/record',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    test(
      '[entity-t739] core.schema makes the tables and indexes on PostgreSQL, and a strict start passes after it',
      async () => {
        config.load({ sources: [testTool.source({})] });
        const env = testTool.envOf('SQL_POSTGRES');
        const schema = `records_schema_${String(process.pid)}_${String(Date.now() % 1_000_000)}`;
        const database = SqlPostgres.create('schema-db')
          .configure({
            host: env['host'] ?? '',
            port: env['port'] === undefined ? undefined : Number(env['port']),
            database: env['database'] ?? '',
            user: env['user'] ?? '',
            password: env['password'],
          })
          .attach();
        await database.connect();
        await database.execute(`CREATE SCHEMA ${schema}`);
        try {
          const store = PostgresRecordStore.create('pg-schema')
            .database(database)
            .schema(schema)
            .attach();
          await store.connect();
          config.$testSet(SchemaConfig, { onStart: false });
          const jobs = RecordCollection.define({
            namespace: 'pg',
            name: 'jobs',
            store: 'pg-schema',
            claims: CLAIMS,
            indexes: [{ name: 'state', fields: ['state'] }],
          });
          const missing = await testTool.rejectionOf(jobs.start());
          assert.ok(missing instanceof DeveloperError);
          assert.equal(missing.code, 'leyyo.record.missing-collection');
          const out = await printed(['--step', 'records.pg.pg-schema']);
          assert.equal(out, 'records.pg.pg-schema: ensured\n');
          await jobs.start();
          assert.ok(
            await isMade(jobs.collection, ['ix_leyyo_pg_jobs_state', 'ix_leyyo_pg_jobs_due']),
          );
          // Again: what exists is left.
          await printed(['--step', 'records.pg.pg-schema']);
          await store.close();
        } finally {
          await database.execute(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await database.close();
          recordStores.$testReset();
          config.$testReset();
        }
      },
      SERVER_MS,
    );
  },
);
