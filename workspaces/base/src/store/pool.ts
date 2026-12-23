import { createAttachWatch, DeveloperError, testResets, type AttachWatch } from '@leyyo/core';
import { RECORD_DEFAULT_NAME, type RecordStore } from './store.ts';

/** The record stores of the process, by name. */
export interface RecordStores {
  /**
   * The store of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.record.store.not-found` when there is none.
   */
  get(name?: string): RecordStore;
  /** The store of the name, or `undefined`. */
  find(name?: string): RecordStore | undefined;
  /** Every store, in the order they were attached. */
  list(): RecordStore[];
  /**
   * Only for tests: forgets every store and setup without closing them, and the health checks the
   * host registered for them.
   */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class RecordStoresImpl implements RecordStores {
  private readonly _connections = new Map<string, RecordStore>();
  private readonly _pending = new Set<object>();
  /**
   * Tells the host of every store attached once it took its list (inside a bootstrap hook that
   * runs after the host, or while the application runs), so it is opened too (record-39); the
   * watch of `@leyyo/core`, put back by `$testReset` as the one of a data-source pool.
   */
  readonly watch: AttachWatch<RecordStore> = createAttachWatch<RecordStore>();

  get(name = RECORD_DEFAULT_NAME): RecordStore {
    const found = this._connections.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.record.store.not-found', `No record store named ${name}`, {
        name,
        hint: 'Repositories find their record store by name (main by default); it exists once its setup is created at startup.',
        fix: `Create it at startup with the record store of your driver, e.g. MongoRecordStore.create('${name}').store('main'), or set the store option of the repository to an attached name.`,
      });
    }
    return found;
  }

  find(name = RECORD_DEFAULT_NAME): RecordStore | undefined {
    return this._connections.get(name);
  }

  list(): RecordStore[] {
    return [...this._connections.values()];
  }

  $testReset(): void {
    this._connections.clear();
    this._pending.clear();
    this.watch.$testReset();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached store.
   * @throws {DeveloperError} `leyyo.record.store.duplicate-name`.
   */
  add(setup: object, connection: RecordStore): void {
    this._pending.delete(setup);
    if (this._connections.has(connection.name)) {
      throw new DeveloperError(
        'leyyo.record.store.duplicate-name',
        `A record store named ${connection.name} is already attached`,
        {
          name: connection.name,
          hint: 'Repositories pick a record store by name, so each name belongs to one store.',
          fix: "Create each store once, or give the second one another name: MongoRecordStore.create('archive').",
        },
      );
    }
    this._connections.set(connection.name, connection);
    this.watch.added(connection);
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the stores.
   */
  verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

const pool = new RecordStoresImpl();

/** The record stores of the process: `recordStores.get('main')`. */
export const recordStores: RecordStores = pool;

/** The pool with the methods the package uses itself; not exported from the package. */
export const storePool: RecordStoresImpl = pool;

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.record.stores', () => {
  recordStores.$testReset();
});
