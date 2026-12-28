import { AsyncLocalStorage } from 'node:async_hooks';
import { BaseError, connections, DeveloperError, logger } from '@leyyo/core';
import type { StoreCollection, StoreRecord, StoreValue } from './collection.ts';
import type { RecordConnectionScope } from './record-connection-scope.ts';
import type { StoreCapabilityMode } from './store-capability-mode.ts';
import type { StoreDurability } from './store-durability.ts';
import { StoreFailedError } from './errors/store-failed.error.ts';
import { StoreUnavailableError } from './errors/store-unavailable.error.ts';
import { FQN } from '../leyyo/namespace.ts';

/** The connection scope of a store that does not say (a getter, so adapters can override it). */
const DEFAULT_SCOPE: RecordConnectionScope = 'process';

/** The durability of a store that does not say (a getter, so adapters can override it). */
const DEFAULT_DURABILITY: StoreDurability = 'durable';

/** Whether a store that does not say is in an open transaction (a getter, for the adapters). */
const NOT_IN_TRANSACTION = false;

/** The name of a record store created without one, the same as every leyyo connection's. */
export const RECORD_DEFAULT_NAME = 'main';

/** What an adapter can do natively; a caller checks it before it relies on one of them. */
export interface StoreCapabilities {
  /** The store enforces unique indexes (`StoreIndex.unique`). */
  readonly hasUniqueIndexes: boolean;
  /** `transaction` is atomic across records and collections. */
  readonly hasTransactions: boolean;
  /**
   * `ensureIndex` calls may run at the same time, for one collection and for several, and are
   * faster for it: what makes a schema then asks for all the indexes of the store at once. A store
   * that does not say is asked for one index after the other; `false` when missing.
   */
  readonly hasConcurrentIndexes?: boolean;
}

/**
 * How the store gives the capabilities of the record layer (`@leyyo/record`); a record
 * collection that needs one the store has `none` of stops the start with a `DeveloperError`.
 */
export interface StoreRecordCapabilities {
  /**
   * `StoreCollection.claimDue`: `native` with a row lock that skips locked rows (`FOR UPDATE SKIP
   * LOCKED`, `READPAST`), `fallback` with a compare-and-set loop.
   */
  readonly claimDue: StoreCapabilityMode;
  /**
   * `StoreCollection.expire`: `native` in one statement of the database (or by its TTL index),
   * `fallback` by a sweep that removes each expired record under its CAS.
   */
  readonly expire: StoreCapabilityMode;
  /**
   * `RecordStore.now`: `native` from the database's clock, `fallback` from the server time of a
   * write or the process clock (the adapter's README says which).
   */
  readonly clock: StoreCapabilityMode;
}

/** The record capabilities of a store that does not say: CAS loops and sweeps, no clock. */
const DEFAULT_RECORD_CAPABILITIES: StoreRecordCapabilities = {
  claimDue: 'fallback',
  expire: 'fallback',
  clock: 'none',
};

/**
 * The work of a transaction: every read and write goes through it, and either all writes happen
 * or none. Replace and remove take a record read in the same transaction.
 */
export interface StoreTransaction {
  /** Reads a record inside the transaction. */
  get(collection: StoreCollection, key: string): Promise<StoreRecord | undefined>;
  /** Inserts; fails with `StoreExistsError` when the key is taken (some stores only at commit). */
  insert(collection: StoreCollection, key: string, value: StoreValue): Promise<void>;
  /** Replaces a record read by this transaction. */
  replace(collection: StoreCollection, record: StoreRecord, value: StoreValue): Promise<void>;
  /** Removes a record read by this transaction. */
  remove(collection: StoreCollection, record: StoreRecord): Promise<void>;
  /**
   * Runs `work` once the writes are committed, in the order given; never after a rollback, and
   * once for a transaction the store ran several times. In a transaction that joined an open one
   * of the database (`RecordStore.isInTransaction`) it runs after the commit of that one, which is
   * later than the end of `RecordStore.transaction`. A throw of the work is logged. For what must
   * follow the data: a cache to clear, a worker to wake.
   */
  afterCommit(work: () => void): void;
}

/** The transaction an adapter hands to `runTransaction`; the store adds the rest. */
export type StoreTransactionWrites = Omit<StoreTransaction, 'afterCommit'>;

const log = logger.named(FQN.of('RecordStore'));

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The store of every transaction that `RecordStore.transaction` hands to its work. */
const TRANSACTION_STORES = new WeakMap<StoreTransaction, RecordStore>();

/**
 * A named store where repositories keep their records, on any kind of database: an adapter of
 * `@leyyo/record-couchbase`, `@leyyo/record-postgres`, ... or the memory store of
 * `@leyyo/record/testing`. Adapters extend it; the lifecycle opens it at bootstrap and closes it at
 * shutdown. `@leyyo/record` itself depends on no database.
 */
export abstract class RecordStore<N = unknown> {
  /** The name of the store, unique among the record stores of the process. */
  readonly name: string;
  /** The database of the adapter, e.g. `couchbase`, `postgres`. */
  readonly tech: string;
  /**
   * Whether every key a repository writes in this store starts with the isolation values (`_` for
   * a global entity): the record and its trash record (`t1::42`, as always for an isolated
   * entity), the unique keys (`t1::unique::code::foo`), the id counter (`t1::counter`) and the
   * outbox events (`t1::<uuid>`). Off by default, so existing stores keep their key layout
   * (`unique::code::t1::foo`, `counter::t1`, a bare UUID); turning it on for a store with records
   * needs a data move. A store partitioned by the first segment of the key (Cosmos DB) needs it,
   * so a record and everything written with it share one partition.
   */
  readonly hasIsolationKeys: boolean;

  /**
   * Takes the database, the name and whether keys start with the isolation.
   * @throws {DeveloperError} `leyyo.record.store.invalid-name`.
   */
  protected constructor(tech: string, name: string | undefined, hasIsolationKeys = false) {
    const given = name ?? RECORD_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-name',
        `A record store name is kebab-case: ${given}`,
        {
          name: given,
          hint: 'Store names are lookup keys of repositories and labels of health checks; kebab-case keeps them one form everywhere.',
          fix: "Give the setup a kebab-case name: MongoRecordStore.create('sales-archive').",
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this.hasIsolationKeys = hasIsolationKeys;
  }

  /** The object of the adapter's library (a document store, a database), for what Leyyo does not offer. */
  abstract get native(): N;

  /** Whether the store is connected. */
  abstract get isConnected(): boolean;

  /**
   * How long the client under the store lives: `process` (one client for every call until
   * shutdown) unless the adapter works on a connection of another package that runs per request
   * (`PooledRecordStore`). With `request`, what `native` holds may be the client of the current
   * request only: read it where it is used, never keep it in a field or across requests.
   */
  get connectionScope(): RecordConnectionScope {
    return DEFAULT_SCOPE;
  }

  /** What the adapter supports natively. */
  abstract get capabilities(): StoreCapabilities;

  /**
   * How the adapter gives the capabilities of the record layer; by default a CAS loop for
   * `claimDue`, a sweep for `expire` and no clock. Adapters override it.
   */
  get recordCapabilities(): StoreRecordCapabilities {
    return DEFAULT_RECORD_CAPABILITIES;
  }

  /**
   * The store's own clock in milliseconds since the epoch (UTC), so every pod compares due times,
   * leases and TTLs with one clock.
   * @throws {DeveloperError} `leyyo.record.store.no-capability` when the store has no clock.
   * @throws {StoreUnavailableError} When the store does not answer.
   */
  async now(): Promise<number> {
    this.need('clock');
    return this._guarded('now', () => this.readClock());
  }

  /**
   * Whether the store keeps its records across a restart of its database: `durable` unless the
   * adapter says otherwise (a cache backend is `ephemeral`). The memory store of `/testing` stands
   * in for a durable store in tests, so it is `durable` too.
   */
  get durability(): StoreDurability {
    return DEFAULT_DURABILITY;
  }

  /**
   * Checks that the store keeps records as long as they must be kept.
   * @throws {DeveloperError} `leyyo.record.store.ephemeral` when `durable` is needed and the store
   * is `ephemeral`.
   */
  needDurability(durability: StoreDurability, collection: string): void {
    if (durability === 'durable' && this.durability === 'ephemeral') {
      throw new DeveloperError(
        'leyyo.record.store.ephemeral',
        `The record store ${this.name} (${this.tech}) may lose its records, and ${collection} must keep them`,
        {
          connection: this.name,
          driver: this.tech,
          collection,
          hint: 'An ephemeral store (a cache without disk) loses everything on a restart; records that must survive cannot live there.',
          fix: 'Keep these records in a durable store (a SQL or document store) by the store option of the feature.',
        },
      );
    }
  }

  /**
   * Checks that the store gives a capability of the record layer, natively or by a fallback.
   * @throws {DeveloperError} `leyyo.record.store.no-capability` when it has `none` of it.
   */
  need(capability: keyof StoreRecordCapabilities): void {
    if (this.recordCapabilities[capability] === 'none') {
      throw new DeveloperError(
        'leyyo.record.store.no-capability',
        `The record store ${this.name} (${this.tech}) cannot do ${capability}`,
        {
          connection: this.name,
          driver: this.tech,
          capability,
          hint: 'The record layer needs this capability of the store, and its adapter has neither a native way nor a fallback for it.',
          fix: 'Keep these records in a store whose adapter gives it (PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Couchbase, Cosmos DB, Firestore, DynamoDB or the memory store); the README of @leyyo/record lists them.',
        },
      );
    }
  }

  /**
   * Connects; the lifecycle calls it at bootstrap.
   * @param signal ends the wait at the deadline of `connections` (`CONNECTIONS_OPEN_TIMEOUT_MS` of
   * `@leyyo/core`): a store that waits for a server fails at once then, so the next call tries again.
   */
  abstract connect(signal?: AbortSignal): Promise<void>;

  /** Lets go of the connection; the lifecycle calls it at shutdown. */
  abstract close(): Promise<void>;

  /**
   * Waits for the open of a store that is not connected yet but known to `connections` of
   * `@leyyo/core`: one attached after the host opened the others (inside a bootstrap hook, or while
   * the application runs), whose open is under way or failed and is tried again here (record-39).
   * Nothing for a connected store, and nothing without the host (a script connects it itself).
   * Every operation of the store and its collections calls it.
   * @throws {Error} what the open throws; {StoreUnavailableError} after the shutdown.
   */
  async ensureOpen(): Promise<void> {
    if (!this.isConnected) {
      await connections.find('record-store', this.name)?.ensureOpen();
    }
  }

  /**
   * The collection (or table) of the name; created by a command, not here.
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  abstract collection(name: string): StoreCollection;

  /**
   * Answers when the store does; for health checks.
   * @throws {StoreUnavailableError} When it does not.
   */
  async ping(): Promise<void> {
    await this._guarded('ping', () => this.sendPing());
  }

  /**
   * The store whose `transaction` handed out `tx`, or `undefined` for a transaction made another
   * way; a record collection joins a transaction of its own store only.
   */
  static ofTransaction(tx: StoreTransaction): RecordStore | undefined {
    return TRANSACTION_STORES.get(tx);
  }

  /**
   * Whether the running call is inside an open transaction of the store's database that the writes
   * of the store join (the `transaction` and `@Transactional` of `@leyyo/sql` around a SQL store):
   * its writes are kept only when that one commits. Always `false` for a store whose database has
   * no such transactions, and inside the work of `transaction`, whose writes go through its `tx`.
   */
  get isInTransaction(): boolean {
    return NOT_IN_TRANSACTION;
  }

  /**
   * Runs `work` once the writes the call made so far are committed: at once, or, inside an open
   * transaction the store joined (`isInTransaction`), after its commit and never after its
   * rollback. A throw of the work is logged. For what follows a single write (a cache to clear);
   * inside `transaction` use `tx.afterCommit`.
   */
  afterCommit(work: () => void): void {
    this._ran(work);
  }

  /**
   * Notes the open transaction of the call (`isInTransaction`) and answers a check that throws once
   * it ended. A call that waits, or has several steps, runs it right before each write: when its
   * caller gave the transaction up meanwhile (a `Promise.all` one of whose writes failed), the
   * write would run on its own and stay, after the rollback of the others. Without an open
   * transaction the check does nothing.
   */
  transactionCheck(): () => void {
    return () => undefined;
  }

  /**
   * Runs `work` outside the open transaction the store would join (`isInTransaction`), on
   * connections of its own: its writes are kept whatever becomes of that transaction, and they
   * hold no lock until its end. For what must be seen by others at once (a lease, a claim). It
   * takes a second connection of the pool meanwhile, and waits forever for a row the open
   * transaction itself has locked, so it touches only records that one does not. On MySQL and
   * SQL Server it can wait for a gap too: when the open transaction upserted a new record or patched a
   * missing one (on MySQL also removed one), a new record whose key lies in the same gap between two
   * keys of that table waits as well. SQLite has one
   * connection: there the work stays in the transaction.
   */
  outsideTransaction<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }

  /**
   * Runs `work` as one whole of the open transaction the store joined (`isInTransaction`): when it
   * throws, its writes are undone (a savepoint) and the error goes on, so the caller may catch it
   * and commit the rest. Works at once in one transaction run one after the other, and other writes
   * called meanwhile wait for their end; so `work` never awaits a write that was called outside it:
   * an SQL store ends that one with `leyyo.record.sql.savepoint-wait` after 15 seconds. Without an open transaction it only runs
   * `work`.
   */
  savepoint<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }

  /**
   * `savepoint` for work of leyyo's own that awaits nothing of its caller (`insertMany`): the writes
   * called beside it wait for its end however long it takes, since it never waits for them.
   * @internal
   */
  ownSavepoint<T>(work: () => Promise<T>): Promise<T> {
    return this.savepoint(work);
  }

  /**
   * Runs the work in a transaction; an error thrown by the work rolls it back and comes out as it
   * was thrown. Inside an open transaction of the database (`isInTransaction`) the work joins it.
   * @throws {DeveloperError} `leyyo.record.store.no-transactions` when the adapter has none.
   */
  async transaction<T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    if (!this.capabilities.hasTransactions) {
      throw new DeveloperError(
        'leyyo.record.store.no-transactions',
        `The record store ${this.name} (${this.tech}) has no transactions`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The adapter of this store runs no transactions, so writes cannot be grouped into one.',
          fix: 'Write without transaction(...), or use a store whose driver has transactions; the README of the driver says which have them.',
        },
      );
    }
    // The errors of the transaction's own calls; any other error of the work is the work's own and
    // comes out as it was thrown (a `TypeError` too, never a `StoreFailedError`).
    let own: { readonly error: unknown } | undefined;
    const isJoined = this.isInTransaction;
    const check = this.transactionCheck();
    const inCall = AsyncLocalStorage.snapshot();
    let committed: (() => void)[] = [];
    const result = await this._guarded(
      'transaction',
      () => {
        check();
        return this.runTransaction(async (tx) => {
          // The store may run the work again: only what the last run left follows the commit.
          const later: (() => void)[] = [];
          committed = later;
          const fromStore = new Set<unknown>();
          let active = true;
          const assertActive = (): void => {
            if (!active) {
              throw new DeveloperError(
                'leyyo.record.store.closed-transaction',
                `The transaction of record store ${this.name} is closed`,
                {
                  connection: this.name,
                  driver: this.tech,
                  hint: 'Await each transaction operation inside the transaction callback.',
                },
              );
            }
          };
          const watch = async <R>(
            collection: StoreCollection,
            call: () => Promise<R>,
          ): Promise<R> => {
            assertActive();
            if (collection.store !== this) {
              throw new DeveloperError(
                'leyyo.record.store.foreign-collection',
                `The transaction of record store ${this.name} received a collection of another store`,
                {
                  connection: this.name,
                  driver: this.tech,
                  collection: collection.name,
                  collectionStore: collection.store.name,
                },
              );
            }
            try {
              return await call();
            } catch (e) {
              fromStore.add(e);
              throw e;
            }
          };
          const watched: StoreTransaction = {
            get: (c, key) => watch(c, () => tx.get(c, key)),
            insert: (c, key, value) => watch(c, () => tx.insert(c, key, value)),
            replace: (c, record, value) => watch(c, () => tx.replace(c, record, value)),
            remove: (c, record) => watch(c, () => tx.remove(c, record)),
            afterCommit: (after) => {
              assertActive();
              if (isJoined) {
                check();
                // Kept or undone with the open transaction of the call.
                inCall(() => {
                  this.afterCommit(after);
                });
              } else {
                later.push(after);
              }
            },
          };
          TRANSACTION_STORES.set(watched, this);
          try {
            return await work(watched);
          } catch (e) {
            if (!fromStore.has(e)) {
              own = { error: e };
            }
            throw e;
          } finally {
            active = false;
          }
        });
      },
      (e) => own !== undefined && own.error === e,
    );
    for (const after of committed) {
      this._ran(after);
    }
    return result;
  }

  /** Sends a ping. */
  protected abstract sendPing(): Promise<void>;

  /**
   * Reads the store's clock; only called when `recordCapabilities.clock` is not `none`.
   * @throws {DeveloperError} `leyyo.record.store.no-capability` unless an adapter overrides it.
   */
  protected readClock(): Promise<number> {
    this.need('clock');
    throw new DeveloperError(
      'leyyo.record.store.no-capability',
      `The record store ${this.name} (${this.tech}) says it has a clock but reads none`,
      {
        connection: this.name,
        driver: this.tech,
        capability: 'clock',
        hint: 'An adapter that gives recordCapabilities.clock overrides readClock.',
        fix: 'Override readClock in the adapter, or give clock: none.',
      },
    );
  }
  /** Runs the work atomically; rethrows the work's own error. */
  protected abstract runTransaction<T>(
    work: (tx: StoreTransactionWrites) => Promise<T>,
  ): Promise<T>;

  /** Runs work that follows a commit; its failure is logged, the writes stay. */
  private _ran(work: () => void): void {
    try {
      work();
    } catch (e) {
      log.warn('work after the commit of a transaction failed', BaseError.cast(e), {
        connection: this.name,
        driver: this.tech,
      });
    }
  }

  private async _guarded<T>(
    op: string,
    call: () => Promise<T>,
    isOwn: (e: unknown) => boolean = () => false,
  ): Promise<T> {
    await this.ensureOpen();
    if (!this.isConnected) {
      throw new StoreUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    try {
      return await call();
    } catch (e) {
      if (e instanceof BaseError || isOwn(e)) {
        throw e;
      }
      throw StoreFailedError.from(e, { connection: this.name, driver: this.tech, op });
    }
  }
}
