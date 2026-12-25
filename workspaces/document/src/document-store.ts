import { BaseError, DeveloperError, type ErrorParams } from '@leyyo/core';
import type { DocumentCollection, DocumentBase } from '@leyyo/document';
import {
  DocumentChangedError,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentRegexLimitError,
  DocumentUnavailableError,
  documents,
  type DocumentTransaction,
} from '@leyyo/document';
import {
  RecordStoreSetup,
  PooledRecordStore,
  StoreAbortedError,
  StoreChangedError,
  StoreCollection,
  StoreExistsError,
  StoreMissingError,
  StoreRegexLimitError,
  StoreUnavailableError,
  type PooledConnectionClass,
  type PooledConnectionRef,
  type StoreCapabilities,
  type StoreGroupQuery,
  type StoreGroupResult,
  type StoreIndex,
  type StorePatch,
  type StoreQuery,
  type StoreRecord,
  type StoreTransactionWrites,
  type StoreValue,
  type StoreWhere,
  type StoreWriteOptions,
} from '@leyyo/record';

/** Options a document adapter's setup collects, by setup method. */
export interface DocumentRecordStoreOptions<D extends DocumentBase> {
  readonly store?: PooledConnectionRef<D>;
  readonly hasIsolationKeys?: boolean;
}

/** The setup of a document adapter: `.store(...)`, `.isolationKeys(...)`, `.attach()`. */
export class DocumentRecordStoreSetup<
  S extends DocumentRecordStore<D>,
  D extends DocumentBase,
> extends RecordStoreSetup<S, DocumentRecordStoreOptions<D>> {
  /**
   * The document store of `@leyyo/document-*` the records live in, by its name, a DI token or
   * itself; `main` when left out.
   */
  store(store: PooledConnectionRef<D>): this {
    return this.set('store', store);
  }

  /**
   * Whether every key a repository writes starts with the isolation (`hasIsolationKeys` of
   * `RecordStore`); off by default, so the key layout stays as it is. A Cosmos DB store
   * partitioned per isolation needs it (see `@leyyo/record-cosmos`); turning it on for a store that
   * has records needs a data move.
   */
  isolationKeys(isOn: boolean): this {
    return this.set('hasIsolationKeys', isOn);
  }
}

/**
 * A record store on a document store of `@leyyo/document`: every call goes to the document store,
 * whose queries, transactions and indexes have the same meaning; its errors come out as the errors
 * of `@leyyo/record`. The database adapters (`@leyyo/record-couchbase`, `-mongodb`, `-firestore`,
 * `-dynamodb`) extend it with their store class. It connects the document store when it is not
 * connected and never closes it: the document store belongs to its own host.
 */
export abstract class DocumentRecordStore<
  D extends DocumentBase = DocumentBase,
> extends PooledRecordStore<D> {
  /**
   * Takes the database, the name, the document store given to the setup, its class and whether
   * keys start with the isolation.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    given: PooledConnectionRef<D> | undefined,
    kind: PooledConnectionClass<D>,
    hasIsolationKeys = false,
  ) {
    super(tech, name, given, kind, hasIsolationKeys);
  }

  /** What the document store supports. */
  get capabilities(): StoreCapabilities {
    const { hasUniqueIndexes, hasTransactions } = this.connection.capabilities;
    return { hasUniqueIndexes, hasTransactions };
  }

  /**
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  collection(name: string): DocumentStoreCollection {
    return new DocumentStoreCollection(this, name);
  }

  /** Runs a call of the document store; its errors come out as errors of `@leyyo/record`. */
  async mapped<T>(params: ErrorParams, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw documentErrors.map(
        e,
        { connection: this.name, driver: this.tech, ...params },
        (error) => this.isRegexLimit(error),
      );
    }
  }

  /**
   * Whether an error the document store did not map is the limit of a regular expression (a
   * long text), answered as `StoreRegexLimitError`; none by default. A driver whose database
   * answers its limit with a general error overrides it (entity-730).
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; adapters override it
  protected isRegexLimit(_error: BaseError): boolean {
    return false;
  }

  /**
   * Runs the work in a transaction of the document store. An error of the work's own (not an
   * error of a store, e.g. a `TypeError`) comes out as it was thrown, also when the document store
   * wrapped it.
   */
  protected async runTransaction<T>(work: (tx: StoreTransactionWrites) => Promise<T>): Promise<T> {
    let own: { readonly error: unknown } | undefined;
    try {
      return await this.mapped({ op: 'transaction' }, () =>
        this.native.transaction(async (tx) => {
          try {
            return await work(new DocumentStoreTransaction(tx));
          } catch (e) {
            if (!(e instanceof BaseError)) {
              own = { error: e };
            }
            throw e;
          }
        }),
      );
    } catch (e) {
      const error = own?.error;
      if (
        own !== undefined &&
        (e === error || (e instanceof BaseError && e.$causes.includes(error as Error)))
      ) {
        throw error;
      }
      throw e;
    }
  }

  protected lookup(name: string | undefined): unknown {
    return documents.get(name);
  }
}

/** Turns the errors of `@leyyo/document` into the errors of `@leyyo/record`. */
class DocumentErrors {
  /** The entity error of a document error, with its params and the document error as cause. */
  map(e: unknown, params: ErrorParams, isRegexLimit: (error: BaseError) => boolean): unknown {
    if (!(e instanceof BaseError)) {
      return e;
    }
    const own = { ...params, ...e.params };
    if (e instanceof DocumentExistsError) {
      return StoreExistsError.from(e, own);
    }
    if (e instanceof DocumentChangedError) {
      return StoreChangedError.from(e, own);
    }
    if (e instanceof DocumentConflictError) {
      // Stopped for another write or transaction, no CAS of the caller: the same call may run again.
      return StoreAbortedError.from(e, own);
    }
    if (e instanceof DocumentMissingError) {
      return StoreMissingError.from(e, own);
    }
    if (e instanceof DocumentUnavailableError) {
      return StoreUnavailableError.from(e, own);
    }
    if (e instanceof DocumentRegexLimitError || isRegexLimit(e)) {
      // MongoDB's match limit: a client error, which the repository answers as InvalidFilterError.
      return StoreRegexLimitError.from(e, own);
    }
    return e;
  }
}

const documentErrors = new DocumentErrors();

/** A transaction of the document store, taking the collections of the record store. */
class DocumentStoreTransaction implements StoreTransactionWrites {
  private readonly _tx: DocumentTransaction;

  constructor(tx: DocumentTransaction) {
    this._tx = tx;
  }

  get(collection: StoreCollection, key: string): Promise<StoreRecord | undefined> {
    return this._tx.get(this._native(collection), key);
  }

  insert(collection: StoreCollection, key: string, value: StoreValue): Promise<void> {
    return this._tx.insert(this._native(collection), key, value);
  }

  replace(collection: StoreCollection, record: StoreRecord, value: StoreValue): Promise<void> {
    return this._tx.replace(this._native(collection), record, value);
  }

  remove(collection: StoreCollection, record: StoreRecord): Promise<void> {
    return this._tx.remove(this._native(collection), record);
  }

  private _native(collection: StoreCollection): DocumentCollection {
    if (collection instanceof DocumentStoreCollection) {
      return collection.native;
    }
    throw new DeveloperError(
      'leyyo.record.store.foreign-collection',
      `A transaction of a record store took a collection of another kind: ${collection.name}`,
      {
        collection: collection.name,
        connection: collection.store.name,
        driver: collection.store.tech,
        hint: 'A transaction reads and writes only the collections of its own store.',
        fix: 'Pass a collection of the store that runs the transaction (store.collection(name)).',
      },
    );
  }
}

/**
 * A collection of a document adapter: the collection of the same name in the document store. The
 * queries of `@leyyo/record` and `@leyyo/document` are the same, so they pass as they are.
 */
export class DocumentStoreCollection extends StoreCollection<DocumentCollection> {
  private readonly _store: DocumentRecordStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  constructor(store: DocumentRecordStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The collection of the document store. */
  get native(): DocumentCollection {
    return this._store.native.collection(this.name);
  }

  protected readOne(key: string): Promise<StoreRecord | undefined> {
    return this._call(key, () => this.native.get(key));
  }

  protected readMany(keys: readonly string[]): Promise<(StoreRecord | undefined)[]> {
    return this._call(undefined, () => this.native.getMany(keys));
  }

  protected checkExists(key: string): Promise<boolean> {
    return this._call(key, () => this.native.exists(key));
  }

  protected writeNew(key: string, value: StoreValue): Promise<string | undefined> {
    return this._call(key, () => this.native.insert(key, value));
  }

  protected writeReplace(
    key: string,
    value: StoreValue,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    return this._call(key, () => this.native.replace(key, value, options));
  }

  protected writeUpsert(key: string, value: StoreValue): Promise<string | undefined> {
    return this._call(key, () => this.native.upsert(key, value));
  }

  protected writePatch(
    key: string,
    patch: StorePatch,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    return this._call(key, () => this.native.patch(key, patch, options));
  }

  protected writeRemove(key: string, options: StoreWriteOptions): Promise<void> {
    return this._call(key, () => this.native.remove(key, options));
  }

  protected writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return this._call(key, () => this.native.increment(key, { delta, initial }));
  }

  /** `@leyyo/document` pushes `select` down to every driver. */
  protected override readonly canSelectNatively: boolean = true;

  protected readQuery(query: StoreQuery): Promise<StoreRecord[]> {
    return this._call(undefined, () => this.native.find(query));
  }

  protected readCount(where: readonly StoreWhere[], isConsistent: boolean): Promise<number> {
    return this._call(undefined, () => this.native.count(where, { isConsistent }));
  }

  protected readGroups(query: StoreGroupQuery): Promise<StoreGroupResult> {
    return this._call(undefined, () => this.native.aggregate(query));
  }

  protected writeCollection(indexes: readonly StoreIndex[]): Promise<void> {
    return this._call(undefined, () => this.native.ensureCollection(indexes));
  }

  protected writeIndex(index: StoreIndex): Promise<void> {
    return this._call(undefined, () => this.native.ensureIndex(index));
  }

  private _call<T>(key: string | undefined, call: () => Promise<T>): Promise<T> {
    return this._store.mapped(
      { collection: this.name, ...(key === undefined ? {} : { key }) },
      call,
    );
  }
}
