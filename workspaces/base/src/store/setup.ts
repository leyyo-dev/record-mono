import { attachGuard, DeveloperError } from '@leyyo/core';
import { RECORD_DEFAULT_NAME, type RecordStore } from './store.ts';
import { storePool } from './pool.ts';

/** Creates the store from the collected options; an adapter passes a closure over its constructor. */
export type RecordStoreFactory<S extends RecordStore, O extends object> = (
  options: Readonly<Partial<O>>,
  name: string | undefined,
) => S;

/**
 * The setup of a record store: the adapter's own method, `.attach()`. Each method is called at
 * most once; a setup is attached once, and one left without `.attach()` is attached at the start.
 */
export class RecordStoreSetup<S extends RecordStore, O extends object = object> {
  private readonly _name: string | undefined;
  private readonly _create: RecordStoreFactory<S, O>;
  private readonly _options: Partial<O> = {};
  private _isUsed = false;

  /** Takes the name given to `create` and how the store is made. */
  constructor(name: string | undefined, create: RecordStoreFactory<S, O>) {
    this._name = name;
    this._create = create;
    attachGuard.check({
      kind: 'record store',
      name: this._name ?? RECORD_DEFAULT_NAME,
      owner: '@leyyo/record',
      skipCreator: true,
    });
    storePool.track(this);
  }

  /**
   * Creates the store and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.record.store.attached`, `leyyo.record.store.duplicate-name` and the
   * checks of the store.
   */
  attach(): S {
    this._assertOpen();
    attachGuard.check({
      kind: 'record store',
      name: this._name ?? RECORD_DEFAULT_NAME,
      owner: '@leyyo/record',
    });
    this._isUsed = true;
    const store = this._create(this._options, this._name);
    storePool.add(this, store);
    return store;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.record.store.repeated-option`, `leyyo.record.store.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.record.store.repeated-option',
        `.${String(key)}() can be called once on a record setup`,
        {
          method: String(key),
          hint: 'Each setup method sets one group of options; a second call would silently replace the first.',
          fix: `Pass all the options in one .${String(key)}(...) call; for a second store, start a new setup with XRecordStore.create('other-name').`,
        },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.record.store.attached',
        'This record setup is already attached; create a new one',
        {
          name: this._name ?? RECORD_DEFAULT_NAME,
          hint: 'A setup creates one record store at attach(); after it, its options and attach() no longer reach anything.',
          fix: "Set every option before attach(), and start a new setup for another store: XRecordStore.create('other-name').",
        },
      );
    }
  }
}
