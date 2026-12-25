import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  type ErrorParams,
  config,
  connections,
  Injectable,
  logger,
  OnBootstrap,
  OnReady,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PooledRecordStore,
  recordStores,
  RecordStoreHost,
  RecordStoreSetup,
  StoreUnavailableError,
} from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';

beforeEach(() => {
  config.load({ sources: [testTool.source({ CONNECTIONS_START_TRIES: 1 })] });
});

afterEach(async () => {
  config.$testReset();
  recordStores.$testReset();
  connections.$testReset();
  await testResets.$testRun();
});

/** A memory store that is closed until `connect`, like a store on a server. */
class ColdStore extends MemoryRecordStore {
  /** How often `connect` was called. */
  connects = 0;
  /** When set, `connect` waits for it. */
  gate: Promise<void> | undefined;
  /** When set, `connect` fails with it. */
  failure: Error | undefined;
  private _isOpen = false;

  /** The setup of a cold store; its `connect` waits for `gate` when one is given. */
  static cold(name: string, gate?: Promise<void>): RecordStoreSetup<ColdStore> {
    return new RecordStoreSetup<ColdStore>(name, (_, n) => new ColdStore(n, gate));
  }

  protected constructor(name: string | undefined, gate: Promise<void> | undefined) {
    super(name, true, false, Date.now);
    this.gate = gate;
  }

  override get isConnected(): boolean {
    return this._isOpen;
  }

  override async connect(): Promise<void> {
    this.connects++;
    await this.gate;
    if (this.failure !== undefined) {
      throw this.failure;
    }
    this._isOpen = true;
  }

  override close(): Promise<void> {
    this._isOpen = false;
    return Promise.resolve();
  }
}

/** What the application's hooks of a test do; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void; ready: () => Promise<void> | void } = {
  bootstrap: () => undefined,
  ready: () => undefined,
};

/** An application class whose bootstrap hook runs after `RecordStoreHost` opened the stores. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [RecordStoreHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }

  @OnReady()
  async use(): Promise<void> {
    await steps.ready();
  }
}

/** An application class whose bootstrap hook says it runs before `RecordStoreHost`. */
@Injectable()
class EarlySetup {
  @OnBootstrap({ before: [RecordStoreHost] })
  attach(): void {
    ColdStore.cold('early').attach();
  }
}

function down(): StoreUnavailableError {
  return new StoreUnavailableError({ connection: 'late', driver: 'memory', op: 'connect' });
}

describe('record stores attached inside a bootstrap hook (record-39)', () => {
  test('[record-t40] a store attached in a bootstrap hook after the host is opened once, has its health check and closes at shutdown', async () => {
    const infra = testTool.infra();
    let late: ColdStore | undefined;
    steps.bootstrap = () => {
      late = ColdStore.cold('late').attach();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.ok(late !== undefined);
      assert.equal(late.isConnected, true);
      assert.equal(late.connects, 1);
      assert.equal(infra.checks.get('record-store-late')?.connection?.name, 'late');
      await late.collection('items').insert('a', { n: 1 });
      testMatch.like(await late.collection('items').get('a'), { value: { n: 1 } });
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[record-t41] a hook that uses a store attached in a bootstrap hook waits for its open, never a second one', async () => {
    let late: ColdStore | undefined;
    let release = (): void => undefined;
    steps.bootstrap = async () => {
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      late = ColdStore.cold('late', gate).attach();
      // The rest of the same hook already writes, while the open is under way.
      const writing = late.collection('items').insert('a', { n: 1 });
      await testTool.flush();
      assert.equal(late.isConnected, false);
      release();
      await writing;
    };
    steps.ready = async () => {
      await late?.collection('items').insert('b', { n: 2 });
    };
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(late?.connects, 1);
      assert.equal(await late.collection('items').count(), 2);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[record-t42] a store attached in a bootstrap hook that cannot open fails the start with StoreUnavailableError and is closed', async () => {
    let late: ColdStore | undefined;
    steps.bootstrap = () => {
      late = ColdStore.cold('late').attach();
      late.failure = down();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'RecordStoreHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof StoreUnavailableError, String(error.$causes[0]));
    assert.ok(error.$causes[0] instanceof ServiceUnavailableError);
    assert.equal(lifecycle.state, 'failed');
    assert.equal(late?.isConnected, false);
  });

  test('[record-t43] a store attached in a ready hook is opened before the application runs; one that cannot open fails the start', async () => {
    let late: ColdStore | undefined;
    steps.bootstrap = () => undefined;
    steps.ready = () => {
      late = ColdStore.cold('late').attach();
    };
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(late?.isConnected, true);
    } finally {
      await lifecycle.stop();
    }
    recordStores.$testReset();
    connections.$testReset();
    steps.ready = () => {
      ColdStore.cold('late').attach().failure = down();
    };
    const failing = testTool.lifecycle([RecordStoreHost, AppSetup]);
    const error = (await testTool.rejectionOf(failing.start())) as BaseError;
    testMatch.like(error.params, { stage: 'verify', target: 'RecordStoreHost' });
    assert.ok(error.$causes[0] instanceof StoreUnavailableError);
  });

  test('[record-t44] a store attached while the application runs is opened at once and closes at shutdown', async () => {
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    const late = ColdStore.cold('runtime').attach();
    try {
      await late.collection('items').insert('a', { n: 1 });
      assert.equal(late.connects, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[record-t45] a store attached while the application runs that cannot open is logged as an error, and its next use opens it', async () => {
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const late = ColdStore.cold('runtime').attach();
      late.failure = down();
      await testTool.until(() =>
        lines.some(
          (line) => line.message === 'a record store attached after the start failed to open',
        ),
      );
      const failed = await testTool.rejectionOf(late.collection('items').insert('a', { n: 1 }));
      assert.ok(failed instanceof StoreUnavailableError);
      late.failure = undefined;
      await late.collection('items').insert('a', { n: 1 });
      assert.equal(late.isConnected, true);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[record-t46] a bootstrap hook that says before: [RecordStoreHost] attaches in time: the host opens it as any other', async () => {
    const lifecycle = testTool.lifecycle([RecordStoreHost, EarlySetup]);
    await lifecycle.start();
    try {
      const early = recordStores.get('early');
      assert.ok(early instanceof ColdStore);
      assert.equal(early.isConnected, true);
      assert.equal(early.connects, 1);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[record-t47] a store attached after the shutdown is not opened, and its use fails as unavailable', async () => {
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    await lifecycle.stop();
    const late = ColdStore.cold('after').attach();
    await testTool.flush();
    assert.equal(late.connects, 0);
    assert.ok(
      (await testTool.rejectionOf(late.collection('items').insert('a', { n: 1 }))) instanceof
        StoreUnavailableError,
    );
  });

  test('[record-t48] an application that connects the late store itself too opens it without a failure, and both closes are taken', async () => {
    let late: ColdStore | undefined;
    steps.bootstrap = async () => {
      late = ColdStore.cold('late').attach();
      await late.connect();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([RecordStoreHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(late?.isConnected, true);
    } finally {
      await late?.close();
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });
});

/** A connection of another package that takes no signal; its open waits for `gate`. */
class SlowConnection {
  isConnected = false;
  opens = 0;
  gate: Promise<void> | undefined;

  async connect(): Promise<void> {
    this.opens++;
    await this.gate;
    this.isConnected = true;
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

/** A store over it, as the SQL and document adapters are. */
class SlowStore extends PooledRecordStore<SlowConnection> {
  readonly capabilities = MemoryRecordStore.create('caps').attach().capabilities;

  static over(connection: SlowConnection): RecordStoreSetup<SlowStore> {
    return new RecordStoreSetup<SlowStore>('slow', (_, n) => new SlowStore(n, connection));
  }

  protected constructor(name: string | undefined, connection: SlowConnection) {
    super('slow', name, connection, SlowConnection);
  }

  mapped<T>(_params: ErrorParams, call: () => Promise<T>): Promise<T> {
    return call();
  }

  collection(): never {
    throw new ServiceUnavailableError();
  }

  protected lookup(): undefined {
    return undefined;
  }

  protected runTransaction(): never {
    throw new ServiceUnavailableError();
  }
}

describe('an aborted open of a pooled store', () => {
  test('[record-t110] fails at once, also over a connection that takes no signal, and the next connect opens again', async () => {
    const connection = new SlowConnection();
    connection.gate = new Promise<void>(() => undefined);
    const store = SlowStore.over(connection).attach();
    const controller = new AbortController();
    const connecting = store.connect(controller.signal);
    await testTool.settle(1);
    controller.abort();
    const error = await testTool.rejectionOf(connecting);
    assert.ok(error instanceof StoreUnavailableError);
    testMatch.like(error.params, { connection: 'slow', reason: 'aborted' });
    await assert.rejects(store.connect(controller.signal), StoreUnavailableError);
    assert.equal(connection.opens, 1);
    connection.gate = undefined;
    await store.connect(new AbortController().signal);
    assert.equal(store.isConnected, true);
  });

  test('[record-t111] the deadline of a shared first open reaches the store', async () => {
    config.$testReset();
    config.load({
      sources: [testTool.source({ CONNECTIONS_START_TRIES: 1, CONNECTIONS_OPEN_TIMEOUT_MS: '30' })],
    });
    const store = ColdStore.cold('seen').attach();
    const signals: (AbortSignal | undefined)[] = [];
    store.connect = (signal?: AbortSignal): Promise<void> => {
      signals.push(signal);
      return Promise.resolve();
    };
    const host = new RecordStoreHost();
    await host.connect();
    assert.ok(signals[0] instanceof AbortSignal);
    await host.close();
  });
});
