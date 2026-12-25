import { storeMatcher } from '../store/matcher.ts';
import {
  StoreChangedError,
  StoreCollection,
  StoreExistsError,
  StoreMissingError,
  RecordStoreSetup,
  RecordStore,
  type StoreCapabilities,
  type StoreRecordCapabilities,
  type StoreGroupQuery,
  type StoreIndex,
  type StoreGroupResult,
  type StorePatch,
  type StoreQuery,
  type StoreRecord,
  type StoreSchemaState,
  type StoreTransactionWrites,
  type StoreValue,
  type StoreWhere,
  type StoreWriteOptions,
  storePatcher,
} from '../index.ts';

interface Stored {
  readonly value: StoreValue;
  readonly cas: string;
}

type Data = Map<string, Map<string, Stored>>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The values of the fields of a unique index as one comparable string, or `undefined` when one of
 * them is missing (such a record is left out of the index).
 */
function uniqueTuple(value: StoreValue, fields: readonly string[]): string | undefined {
  const values: unknown[] = [];
  for (const field of fields) {
    let current: unknown = value;
    for (const segment of field.split('.')) {
      if (!isObject(current) || !Object.hasOwn(current, segment)) {
        return undefined;
      }
      current = current[segment];
    }
    values.push(current);
  }
  return JSON.stringify(values);
}

const copy = (value: StoreValue): StoreValue => structuredClone(value);

/** Options of the memory store's setup. */
interface MemoryStoreOptions {
  readonly hasUniqueIndexes: boolean;
  readonly hasIsolationKeys: boolean;
  readonly clock: () => number;
  readonly hasStrictSchema: boolean;
}

/** The setup of `MemoryRecordStore`: `.uniqueIndexes(...)`, `.isolationKeys(...)`, `.attach()`. */
export class MemoryStoreSetup extends RecordStoreSetup<MemoryRecordStore, MemoryStoreOptions> {
  /**
   * Whether the store enforces unique indexes; on by default. Off, it stands for a store without
   * them (Couchbase, Firestore): repositories keep unique values with key documents, and a unique
   * index is refused.
   */
  uniqueIndexes(isOn: boolean): this {
    return this.set('hasUniqueIndexes', isOn);
  }

  /**
   * Whether every key a repository writes starts with the isolation (`hasIsolationKeys` of
   * `RecordStore`); off by default. On, it stands for a store partitioned by the isolation
   * (Cosmos DB with the partitioner of `@leyyo/record-cosmos`).
   */
  isolationKeys(isOn: boolean): this {
    return this.set('hasIsolationKeys', isOn);
  }

  /**
   * The clock of the store (`RecordStore.now`), in milliseconds since the epoch; `Date.now` by
   * default. A test gives its own to move time: `.clock(() => at)`.
   */
  clock(clock: () => number): this {
    return this.set('clock', clock);
  }

  /**
   * Whether the store tells what exists of a collection (`inspect`), like a database: only the
   * collections and indexes made by `ensureCollection` and `ensureIndex`. Off by default: a memory
   * collection is made on first use, and `inspect` cannot tell (`undefined`). Writes work either
   * way; it is for tests of a start that checks the schema.
   */
  strictSchema(isOn: boolean): this {
    return this.set('hasStrictSchema', isOn);
  }
}

/**
 * A record store in the process's memory, for tests of code that uses a record store:
 * `MemoryRecordStore.create().attach()`. Queries follow the semantics of `StoreCondition`,
 * like the Couchbase driver. Transactions stage writes privately and validate changed keys and
 * unique indexes before publishing.
 */
export class MemoryRecordStore extends RecordStore<Data> {
  private readonly _data: Data = new Map();
  private readonly _counters = new Map<string, number>();
  private readonly _uniques = new Map<string, Map<string, StoreIndex>>();
  private readonly _hasUniqueIndexes: boolean;
  private readonly _clock: () => number;
  private readonly _hasStrictSchema: boolean;
  /** The collections made by `ensureCollection`, with the indexes made by `ensureIndex`. */
  private readonly _made = new Map<string, Set<string>>();
  /**
   * Open from its creation, as there is nothing to open: a test that forgets `.connect()` works
   * instead of failing with `StoreUnavailableError` (entity-759). `close()` still closes it, so a
   * test of a store that is down closes it first.
   */
  private _isConnected = true;
  private _cas = 0;

  /** The setup of a memory record store. */
  static create(name?: string): MemoryStoreSetup {
    return new MemoryStoreSetup(
      name,
      (o, n) =>
        new MemoryRecordStore(
          n,
          o.hasUniqueIndexes ?? true,
          o.hasIsolationKeys ?? false,
          o.clock ?? Date.now,
          o.hasStrictSchema ?? false,
        ),
    );
  }

  protected constructor(
    name: string | undefined,
    hasUniqueIndexes: boolean,
    hasIsolationKeys: boolean,
    clock: () => number,
    hasStrictSchema = false,
  ) {
    super('memory', name, hasIsolationKeys);
    this._hasUniqueIndexes = hasUniqueIndexes;
    this._clock = clock;
    this._hasStrictSchema = hasStrictSchema;
  }

  /**
   *
   */
  get native(): Data {
    return this._data;
  }

  /**
   *
   */
  get isConnected(): boolean {
    return this._isConnected;
  }

  /**
   *
   */
  get capabilities(): StoreCapabilities {
    return { hasUniqueIndexes: this._hasUniqueIndexes, hasTransactions: true };
  }

  /** Claims and sweeps by CAS like a document store; the clock is the process's (or the setup's). */
  override get recordCapabilities(): StoreRecordCapabilities {
    return { claimDue: 'fallback', expire: 'fallback', clock: 'native' };
  }

  /**
   *
   */
  connect(): Promise<void> {
    this._isConnected = true;
    return Promise.resolve();
  }

  /**
   *
   */
  close(): Promise<void> {
    this._isConnected = false;
    return Promise.resolve();
  }

  /**
   *
   */
  collection(name: string): MemoryStoreCollection {
    return new MemoryStoreCollection(this, name);
  }

  /** The records of a collection; created on first use. */
  docs(collection: string): Map<string, Stored> {
    let docs = this._data.get(collection);
    if (docs === undefined) {
      docs = new Map();
      this._data.set(collection, docs);
    }
    return docs;
  }

  /** The unique indexes of a collection, by name; created on first use. */
  uniques(collection: string): Map<string, StoreIndex> {
    let found = this._uniques.get(collection);
    if (found === undefined) {
      found = new Map();
      this._uniques.set(collection, found);
    }
    return found;
  }

  /**
   * Checks a body about to be written under a key against the unique indexes of its collection,
   * among the records given (the collection's by default).
   * @throws {StoreExistsError} With the index, when another record has the same values.
   */
  checkUnique(
    collection: string,
    key: string,
    value: StoreValue,
    docs: ReadonlyMap<string, Stored> = this.docs(collection),
  ): void {
    for (const index of this.uniques(collection).values()) {
      const where = index.where ?? [];
      const tuple = uniqueTuple(value, index.fields);
      if (tuple === undefined || !storeMatcher.matches(value, where)) {
        continue;
      }
      for (const [other, d] of docs) {
        if (
          other !== key &&
          uniqueTuple(d.value, index.fields) === tuple &&
          storeMatcher.matches(d.value, where)
        ) {
          throw new StoreExistsError({
            connection: this.name,
            driver: this.tech,
            key,
            collection,
            index: index.name,
          });
        }
      }
    }
  }

  /**
   * Notes a collection, or an index of it, as made (`strictSchema`); an index makes its collection
   * too, as on MongoDB.
   */
  made(collection: string, index?: string): void {
    let indexes = this._made.get(collection);
    if (indexes === undefined) {
      indexes = new Set();
      this._made.set(collection, indexes);
    }
    if (index !== undefined) {
      indexes.add(index);
    }
  }

  /** What exists of a collection with `strictSchema`; `undefined` without it. */
  schemaOf(collection: string): StoreSchemaState | undefined {
    if (!this._hasStrictSchema) {
      return undefined;
    }
    const indexes = this._made.get(collection);
    return { hasCollection: indexes !== undefined, indexes: [...(indexes ?? [])] };
  }

  /** A new CAS. */
  nextCas(): string {
    this._cas++;
    return String(this._cas);
  }

  /** Adds to a counter of a collection. */
  increment(key: string, delta: number, initial: number): number {
    const current = this._counters.get(key);
    const next = current === undefined ? initial : current + delta;
    this._counters.set(key, next);
    return next;
  }

  protected sendPing(): Promise<void> {
    return Promise.resolve();
  }

  protected override readClock(): Promise<number> {
    return Promise.resolve(this._clock());
  }

  protected async runTransaction<T>(work: (tx: StoreTransactionWrites) => Promise<T>): Promise<T> {
    const pending = new Map<string, MemoryTransactionCollection>();
    const staged = (collection: StoreCollection): MemoryTransactionCollection => {
      let found = pending.get(collection.name);
      if (found === undefined) {
        found = new MemoryTransactionCollection(this, collection.name);
        pending.set(collection.name, found);
      }
      return found;
    };
    const result = await work({
      get: (collection, key) => staged(collection).get(key),
      insert: async (collection, key, value) => {
        await staged(collection).insert(key, value);
      },
      replace: async (collection, record, value) => {
        await staged(collection).replace(
          record.key,
          value,
          record.cas === undefined ? {} : { cas: record.cas },
        );
      },
      remove: (collection, record) =>
        staged(collection).remove(record.key, record.cas === undefined ? {} : { cas: record.cas }),
    });
    // Validate every collection before publishing any of them, in the same synchronous turn.
    const writes = [...pending.values()].map((collection) => collection.prepareCommit());
    for (const publish of writes) {
      publish();
    }
    return result;
  }
}

/** A collection of `MemoryRecordStore`. */
export class MemoryStoreCollection extends StoreCollection<Map<string, Stored>> {
  private readonly _store: MemoryRecordStore;

  /** Takes the store and the name. */
  constructor(store: MemoryRecordStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The records of the collection, by key. */
  get native(): Map<string, Stored> {
    return this._store.docs(this.name);
  }

  protected readOne(key: string): Promise<StoreRecord | undefined> {
    const found = this.native.get(key);
    return Promise.resolve(
      found === undefined ? undefined : { key, value: copy(found.value), cas: found.cas },
    );
  }

  protected async readMany(keys: readonly string[]): Promise<(StoreRecord | undefined)[]> {
    return Promise.all(keys.map((k) => this.readOne(k)));
  }

  protected checkExists(key: string): Promise<boolean> {
    return Promise.resolve(this.native.has(key));
  }

  protected writeNew(key: string, value: StoreValue): Promise<string | undefined> {
    if (this.native.has(key)) {
      throw new StoreExistsError({
        connection: this.store.name,
        driver: this.store.tech,
        key,
        collection: this.name,
      });
    }
    return Promise.resolve(this._write(key, value));
  }

  protected writeReplace(
    key: string,
    value: StoreValue,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    this._existing(key, options);
    return Promise.resolve(this._write(key, value));
  }

  protected writeUpsert(key: string, value: StoreValue): Promise<string | undefined> {
    return Promise.resolve(this._write(key, value));
  }

  protected writePatch(
    key: string,
    patch: StorePatch,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    const value = storePatcher.apply(this._existing(key, options).value, patch);
    return Promise.resolve(this._write(key, value));
  }

  protected writeRemove(key: string, options: StoreWriteOptions): Promise<void> {
    this._existing(key, options);
    this.native.delete(key);
    return Promise.resolve();
  }

  protected writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return Promise.resolve(this._store.increment(`${this.name}/${key}`, delta, initial));
  }

  protected readQuery(query: StoreQuery): Promise<StoreRecord[]> {
    const where = query.where ?? [];
    const orderBy = query.orderBy ?? [];
    // The key ends every order, with a window or without, in the direction of its last term, as
    // on the SQL servers (so a test sees the order of ties a database gives); without an order
    // the records stay as written.
    const byKey = (a: string, b: string): number => {
      const order = a === b ? 0 : a < b ? -1 : 1;
      return storeMatcher.keyDirection(orderBy) === 'asc' ? order : -order;
    };
    const found = [...this.native]
      .filter(([, d]) => storeMatcher.matches(d.value, where))
      .sort(
        ([ak, a], [bk, b]) =>
          storeMatcher.compare(a.value, b.value, orderBy) ||
          (orderBy.length === 0 ? 0 : byKey(ak, bk)),
      );
    // A keyset page: the records strictly after the place, in the same order.
    const { after } = query;
    const from =
      after === undefined
        ? found
        : found.filter(([key, d]) => {
            const order = storeMatcher.comparePlace(d.value, after, orderBy);
            return order > 0 || (order === 0 && byKey(key, after.key) > 0);
          });
    return Promise.resolve(
      storeMatcher
        .window(from, query.offset, query.limit)
        .map(([key, d]) => ({ key, value: copy(d.value), cas: d.cas })),
    );
  }

  protected readCount(where: readonly StoreWhere[]): Promise<number> {
    return Promise.resolve(
      [...this.native.values()].filter((d) => storeMatcher.matches(d.value, where)).length,
    );
  }

  protected readGroups(query: StoreGroupQuery): Promise<StoreGroupResult> {
    const where = query.where ?? [];
    const values = [...this.native.values()]
      .map((d) => d.value)
      .filter((d) => storeMatcher.matches(d, where));
    return Promise.resolve(storeMatcher.group(values, query));
  }

  /** Makes the map of the records; the store makes it on first use anyway. */
  protected writeCollection(): Promise<void> {
    this._store.docs(this.name);
    this._store.made(this.name);
    return Promise.resolve();
  }

  /** What `ensureCollection` and `ensureIndex` made, with `strictSchema`; else `undefined`. */
  protected override readSchema(): Promise<StoreSchemaState | undefined> {
    return Promise.resolve(this._store.schemaOf(this.name));
  }

  /**
   * Only unique indexes are kept, to be checked on every write; the others the memory store needs
   * not. A unique index that the records already break is not made.
   * @throws {StoreExistsError} With the index, for the first record that breaks it.
   */
  protected writeIndex(index: StoreIndex): Promise<void> {
    if (index.unique !== true) {
      this._store.made(this.name, index.name);
      return Promise.resolve();
    }
    const uniques = this._store.uniques(this.name);
    if (!uniques.has(index.name)) {
      uniques.set(index.name, index);
      try {
        // The other indexes hold already, so a failure here is this one's.
        for (const [key, d] of this.native) {
          this._store.checkUnique(this.name, key, d.value);
        }
      } catch (e) {
        uniques.delete(index.name);
        throw e;
      }
    }
    this._store.made(this.name, index.name);
    return Promise.resolve();
  }

  private _existing(key: string, options: StoreWriteOptions): Stored {
    const found = this.native.get(key);
    if (found === undefined) {
      throw new StoreMissingError({
        connection: this.store.name,
        driver: this.store.tech,
        key,
        collection: this.name,
      });
    }
    if (options.cas !== undefined && options.cas !== found.cas) {
      throw new StoreChangedError({
        connection: this.store.name,
        driver: this.store.tech,
        key,
        collection: this.name,
      });
    }
    return found;
  }

  private _write(key: string, value: StoreValue): string {
    this._store.checkUnique(this.name, key, value, this.native);
    const cas = this._store.nextCas();
    this.native.set(key, { value: copy(value), cas });
    return cas;
  }
}

/** A private copy of one collection, merged with committed data after validating its changes. */
class MemoryTransactionCollection extends MemoryStoreCollection {
  private readonly _original: ReadonlyMap<string, Stored>;
  private readonly _pending: Map<string, Stored>;
  private readonly _committed: Map<string, Stored>;

  constructor(
    private readonly _owner: MemoryRecordStore,
    name: string,
  ) {
    super(_owner, name);
    this._committed = _owner.docs(name);
    this._original = new Map(this._committed);
    this._pending = new Map(this._original);
  }

  override get native(): Map<string, Stored> {
    return this._pending;
  }

  prepareCommit(): () => void {
    const changes = new Map<string, Stored | undefined>();
    for (const [key, record] of this._pending) {
      if (this._original.get(key) !== record) {
        changes.set(key, record);
      }
    }
    for (const key of this._original.keys()) {
      if (!this._pending.has(key)) {
        changes.set(key, undefined);
      }
    }
    if (changes.size === 0) {
      return () => undefined;
    }
    for (const key of changes.keys()) {
      if (this._committed.get(key) !== this._original.get(key)) {
        throw new StoreChangedError({
          connection: this.store.name,
          driver: this.store.tech,
          key,
          collection: this.name,
        });
      }
    }
    if (this._owner.uniques(this.name).size > 0) {
      const merged = new Map(this._committed);
      this._apply(merged, changes);
      for (const [key, record] of changes) {
        if (record !== undefined) {
          this._owner.checkUnique(this.name, key, record.value, merged);
        }
      }
    }
    return () => {
      this._apply(this._committed, changes);
    };
  }

  private _apply(
    records: Map<string, Stored>,
    changes: ReadonlyMap<string, Stored | undefined>,
  ): void {
    for (const [key, record] of changes) {
      if (record === undefined) {
        records.delete(key);
      } else {
        records.set(key, record);
      }
    }
  }
}
