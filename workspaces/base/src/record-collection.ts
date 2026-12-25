import { randomUUID } from 'node:crypto';
import { config, DeveloperError, developerWarnings, schemaSteps } from '@leyyo/core';
import { retryTool } from '@leyyo/util-retry';
import {
  RECORD_DEFAULT_NAME,
  recordStores,
  STORE_MAX_CLAIM,
  StoreAbortedError,
  StoreChangedError,
  StoreExistsError,
  StoreMissingError,
  type StoreClaimPaths,
  type StoreCollection,
  type StoreCondition,
  type StoreDurability,
  type StoreIndex,
  type StoreAfter,
  type StoreOrder,
  RecordStore,
  type StoreRecord,
  type StoreTransaction,
  type StoreValue,
  type StoreWhere,
} from './store/index.ts';
import { RecordsConfig } from './config/records.config.ts';
import { RecordConflictError } from './errors/record-conflict.error.ts';
import { recordSchema } from './record-schema.ts';

/** An index of a record collection: its short name, its fields in order and its conditions. */
export interface RecordIndex {
  /** snake_case; the index is named `ix_{table}_{name}`. */
  readonly name: string;
  readonly fields: readonly string[];
  /** No two records have the same values; only stores with unique indexes take it. */
  readonly unique?: boolean;
  /** A partial index: only the records that match. */
  readonly where?: readonly StoreCondition[];
}

/** What a record collection is: where it lives, its name, its indexes, its TTL and its claims. */
export interface RecordCollectionOptions {
  /** The feature, snake_case: `delayed`. */
  readonly namespace: string;
  /** The collection of the feature, snake_case: `jobs`. The table is `leyyo_delayed_jobs`. */
  readonly name: string;
  /** The record store, by name (kebab-case); `main` when left out. */
  readonly store?: string;
  /** The indexes; queries and claims may only use their fields. */
  readonly indexes?: readonly RecordIndex[];
  /**
   * The field holding the time a record expires, in milliseconds since the epoch: an expired
   * record reads as missing at once, and `expire` removes it. Indexed as `ttl`.
   */
  readonly ttl?: string;
  /** The fields `claimDue` reads and writes; the due field is indexed as `due`. */
  readonly claims?: StoreClaimPaths;
  /**
   * How long the offset between the process clock and the store's clock is used before it is read
   * again, in milliseconds; 10 s by default, `0` reads the store's clock on every call.
   */
  readonly clockRefreshMs?: number;
  /**
   * The feature's own setting of whether `start()` makes the table and its indexes, read when
   * `start()` runs and handed to `schemaSteps.isOnStart(own)` of `@leyyo/core`: e.g.
   * `() => config.get(DelayedSchemaConfig).onStart` (`DELAYED_SCHEMA_ON_START`). `undefined` (or
   * no function) falls back to `SCHEMA_ON_START`, else on in `development` and `test` only.
   */
  readonly schemaOnStart?: () => boolean | undefined;
  /**
   * How long the records must live: `durable` (the default) refuses an `ephemeral` store at the
   * first use, with `leyyo.record.store.ephemeral`; `ephemeral` takes either, for state that may be
   * lost (locks, idempotency keys, rate counters, sessions).
   */
  readonly durability?: StoreDurability;
  /**
   * Whether the reads and writes of the collection join an open transaction of the store's
   * database (`@Transactional`, `transaction(...)` of `@leyyo/sql`), so they are kept or undone
   * with it; `true` by default, for records that belong to the caller's data (a job to run, an
   * event to send). `false` for records other processes must see at once and a rollback must not
   * undo: locks and leases, idempotency and message ids, sessions, claims, counts of attempts.
   * They then run outside it, on connections of their own (`RecordStore.outsideTransaction`; on
   * SQLite, with its one connection, they stay in it), so the pool needs more connections than
   * transactions open at once: with none to spare they fail (`leyyo.record.sql.pool-too-small`). `join(tx)` joins the `tx` it is given
   * either way.
   */
  readonly shouldJoinTransaction?: boolean;
}

/** A record to insert with `insertMany`. */
export interface RecordEntry<T extends StoreValue = StoreValue> {
  readonly key: string;
  readonly value: T;
}

/** A record as read or written: its key, its body and the revision that guards the next write. */
export interface SystemRecord<T extends StoreValue = StoreValue> {
  readonly key: string;
  readonly value: T;
  readonly revision: string;
}

/** What `insertIfAbsent` did: inserted the record, or found one there. */
export interface RecordInsert<T extends StoreValue = StoreValue> {
  readonly isInserted: boolean;
  /** The inserted record, or the one that was there. */
  readonly record: SystemRecord<T>;
}

/** What `insertIfAbsent` of a transaction view did; the revision is known only after commit. */
export interface RecordTransactionInsert<T extends StoreValue = StoreValue> {
  readonly isInserted: boolean;
  /** The inserted value, or the value that was there. */
  readonly value: T;
}

/**
 * A record collection inside a transaction of its store (`collection.join(tx)`): its reads see the
 * transaction's own writes, and its writes happen with the rest of the transaction or not at all.
 * Nothing runs again inside it: a write that loses a race is a `RecordConflictError` that rolls the
 * whole transaction back, and the caller runs the transaction again if it wants to. Writes return
 * no revision; a record read after the commit has it.
 */
export interface RecordTransactionView<T extends StoreValue = StoreValue> {
  /** The record of the key as the transaction sees it, or `undefined` (also when it expired). */
  get(key: string): Promise<SystemRecord<T> | undefined>;
  /**
   * Inserts the record unless one of the key is there (an expired one is removed first).
   * @throws {StoreExistsError} When a unique index of the value is taken (some stores at commit).
   */
  insertIfAbsent(key: string, value: T): Promise<RecordTransactionInsert<T>>;
  /**
   * Replaces the record when it is at `revision`.
   * @throws {RecordConflictError} When the record is at another revision, or gone.
   */
  update(key: string, value: T, revision: string): Promise<void>;
  /**
   * Removes the record when it is at `revision`; without a revision, as it is.
   * @throws {RecordConflictError} When the record is at another revision, or gone.
   */
  remove(key: string, revision?: string): Promise<void>;
  /** Writes the record whether or not one of the key is there. */
  upsert(key: string, value: T): Promise<void>;
  /**
   * Reads the record, hands its value (`undefined` when missing or expired) to `change` and writes
   * what comes back: inserts, replaces, or removes the record for `undefined`. Runs once; returns
   * the value written.
   */
  modify(key: string, change: (current: T | undefined) => T): Promise<T>;
  modify(key: string, change: (current: T | undefined) => T | undefined): Promise<T | undefined>;
  /**
   * `insertIfAbsent` of each record, in order; a key given twice is inserted once.
   * @throws {StoreExistsError} When a unique index of a value is taken (some stores at commit).
   */
  insertMany(entries: readonly RecordEntry<T>[]): Promise<RecordTransactionInsert<T>[]>;
}

/**
 * A query of a record collection: conditions and order on indexed fields, a limit, and for paged
 * lists an offset; `select` reads only some fields of each record.
 *
 * Paging: every store ends the order of a query with the key of the record, so the order is total
 * and the pages of one query never skip or repeat a record that did not change between them, also
 * when many records have the same values at the `orderBy` fields. The caller adds no field for
 * it. Without an `orderBy` a query promises no order: it reads any matching records, and pages of
 * it by `offset` may skip and repeat records, so a paged list gives an `orderBy`.
 */
export interface RecordQuery {
  readonly where?: readonly StoreCondition[];
  readonly orderBy?: readonly StoreOrder[];
  /** 1 to `RECORD_MAX_LIMIT`. */
  readonly limit: number;
  /** How many matching records to skip first, 0 by default; give an `orderBy` with it. */
  readonly offset?: number;
  /**
   * A keyset page: only the records strictly after this place in the order of the query, the
   * order values and the key of the last record of the page before
   * (`storeMatcher.position(last, orderBy)`). Only with an `orderBy`, never with an `offset`. A
   * loop over a set that changes while it is read pages by it: a record that leaves an earlier
   * page moves nothing, so no record that stays is skipped or read twice.
   */
  readonly after?: StoreAfter;
  /**
   * Only these dotted paths of each record (`['startBytes', 'nonce']`), any field, indexed or not;
   * the key and the revision always come. Without it the records are whole.
   */
  readonly select?: readonly string[];
}

/** A claim of the due records. */
export interface RecordClaimOptions {
  /** At most this many, 1 to `RECORD_MAX_LIMIT`. */
  readonly limit: number;
  /** How long the claim holds, in milliseconds. */
  readonly leaseMs: number;
  /** The claimer's token; a new UUID when left out. */
  readonly token?: string;
  /**
   * The time of the claim, in milliseconds since the epoch, for a caller whose contract passes it
   * in (a sender's round, read from `now()` once); the store's clock (`now()`) when left out. The
   * claim holds until `now + leaseMs`.
   */
  readonly now?: number;
  /** Further conditions on indexed fields (`state` is `pending`). */
  readonly where?: readonly StoreCondition[];
}

/** What `expire` removes. */
export interface RecordExpireOptions {
  /**
   * The field of the time, in milliseconds since the epoch, an indexed one; the TTL field when left
   * out. A field other than the TTL lets a store remove old records that never read as missing (the
   * attempts of a webhook by their time).
   */
  readonly field?: string;
  /**
   * What is at or before this time goes, in milliseconds since the epoch, for a caller whose
   * contract passes the time in; the store's clock (`now()`) when left out.
   */
  readonly now?: number;
}

/** How a record collection starts (`RecordCollection.start`). */
export interface RecordStartOptions {
  /**
   * Whether the start checks that the table or collection and its indexes exist, after making them
   * where `schemaSteps.isOnStart()` of `@leyyo/core` says so; on by default. Off only when the
   * caller makes them right after (`ensure`), as a store with `shouldCreateCollections` does: then
   * the start neither makes nor checks them.
   */
  readonly shouldCheck?: boolean;
}

/** The most records one query or claim reads. */
export const RECORD_MAX_LIMIT = STORE_MAX_CLAIM;

/**
 * The longest name of a table, a collection or an index the layer makes: 63, PostgreSQL's limit,
 * the shortest of the databases (MySQL 64, SQL Server and Oracle 128, MongoDB, Couchbase and
 * DynamoDB over 200).
 */
export const RECORD_MAX_NAME = 63;

const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
/** The name of a record store, as `@leyyo/record` takes it. */
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const PREFIX = /^([a-z][a-z0-9_]*_)?$/;
const DEFAULT_PREFIX = 'leyyo_';
const DEFAULT_CLOCK_REFRESH_MS = 10_000;
/**
 * How far the wall clock may move from the monotonic one before the store's clock is read again:
 * more is a step of the clock or a suspended machine.
 */
const CLOCK_STEP_MS = 500;
const INSERT_TRIES = 3;
/** How often a write the database stopped as a deadlock runs, and `ensure` in all. */
const RACE_TRIES = 3;
/** How often `modify` and the transaction of `insertMany` run while other writers win the race. */
const MODIFY_TRIES = 10;

/**
 * The waits between the tries of `modify` and `insertMany`: 5 ms doubled up to 200 ms, fully jittered, so writers
 * that lost a race together do not run into each other again at once (seen on MySQL with five
 * writers on one key, entity-t802, 2026-12-16).
 */
const MODIFY_RETRY = {
  times: MODIFY_TRIES - 1,
  delayMs: 5,
  maxDelayMs: 200,
  jitter: 'full',
} as const;

/** The store's clock as read once, with both clocks of the process halfway through the call. */
interface ClockReading {
  readonly storeMs: number;
  readonly wallMs: number;
  readonly monotonicMs: number;
}

/**
 * A collection of system records (jobs, deliveries, leases, idempotency keys) on a record store,
 * without the meanings of an entity: no cache, events, outbox, history, trash or isolation. Writes
 * go by revision (compare-and-set); claims, expiry and the clock are capabilities of the store.
 *
 * ```ts
 * const jobs = RecordCollection.define<Job>({
 *   namespace: 'delayed', name: 'jobs', ttl: 'expiresAt',
 *   claims: { due: 'dueAt', token: 'claim', until: 'claimUntil' },
 *   indexes: [{ name: 'state', fields: ['state'] }],
 * });
 * await jobs.start(); // at bootstrap, after the store connects
 * ```
 *
 * Every collection joins the schema step `records.{namespace}.{store}` of `@leyyo/core` when it is
 * defined (`records.delayed.main`), so `leyyo run core.schema` makes its table and indexes, and
 * `start` makes them first where `schemaSteps.isOnStart()` says so (development and tests).
 */
export class RecordCollection<T extends StoreValue = StoreValue> {
  /** The options it was defined with. */
  readonly options: RecordCollectionOptions;
  private readonly _indexes: readonly RecordIndex[];
  private readonly _indexed: ReadonlySet<string>;
  private _collection: StoreCollection | undefined;
  private _clock: ClockReading | undefined;

  /**
   * Defines a record collection and adds it to the schema step of its namespace and record store,
   * `records.{namespace}.{store}` (`schemaSteps` of `@leyyo/core`); a collection of the same
   * namespace, name and store defined again replaces the one in the step, so it is added once. It
   * reads nothing and opens nothing until it is used.
   * @throws {DeveloperError} `leyyo.record.invalid-name`,
   * `leyyo.record.invalid-index`, `leyyo.record.invalid-store`.
   */
  static define<T extends StoreValue = StoreValue>(
    options: RecordCollectionOptions,
  ): RecordCollection<T> {
    return new RecordCollection<T>(options);
  }

  protected constructor(options: RecordCollectionOptions) {
    this.options = options;
    this._indexes = [
      ...(options.indexes ?? []),
      ...(options.ttl === undefined ? [] : [{ name: 'ttl', fields: [options.ttl] }]),
      ...(options.claims === undefined ? [] : [{ name: 'due', fields: [options.claims.due] }]),
    ];
    this._indexed = new Set(this._indexes.flatMap((i) => i.fields));
    this._names(DEFAULT_PREFIX);
    const names = this._indexes.map((i) => i.name);
    if (new Set(names).size !== names.length) {
      throw new DeveloperError(
        'leyyo.record.invalid-index',
        `The indexes of ${this._label} have different names`,
        {
          collection: this._label,
          names,
          hint: 'ttl and due are taken by the indexes of the TTL field and the due field.',
          fix: 'Give each index its own snake_case name.',
        },
      );
    }
    const store = options.store ?? RECORD_DEFAULT_NAME;
    if (!KEBAB.test(store)) {
      throw new DeveloperError(
        'leyyo.record.invalid-store',
        `The record store of ${this._label} is named in kebab-case: ${store}`,
        {
          collection: this._label,
          connection: store,
          hint: 'Record stores are attached under kebab-case names; the store also names the schema step of the collection (records.{namespace}.{store}).',
          fix: "Give the name the store was attached under, e.g. store: 'main', or leave it out for main.",
        },
      );
    }
    recordSchema.add(this, store);
  }

  /**
   * The name of the table or collection: the prefix (`RECORD_TABLE_PREFIX`, `leyyo_` by default),
   * the namespace and the name: `leyyo_delayed_jobs`.
   * @throws {DeveloperError} `leyyo.record.invalid-prefix`,
   * `leyyo.record.invalid-name`.
   */
  get table(): string {
    const prefix = config.get(RecordsConfig).tablePrefix;
    if (!PREFIX.test(prefix)) {
      throw new DeveloperError(
        'leyyo.record.invalid-prefix',
        `The table prefix is snake_case ending with _, or empty: ${prefix}`,
        {
          prefix,
          hint: 'The prefix starts the name of every system table and collection; names are snake_case on every database.',
          fix: 'Set RECORD_TABLE_PREFIX to a value like acme_, or leave it out for leyyo_.',
        },
      );
    }
    return this._names(prefix).table;
  }

  /**
   * What `ensure` makes, as one line of the schema step's plan: the table with the prefix of the
   * loaded config and its indexes with their fields,
   * `collection leyyo_delayed_jobs, index ix_leyyo_delayed_jobs_due (dueAt)`; a unique index reads
   * `unique index`, a partial one ends with `partial`.
   * @throws {DeveloperError} The errors of `table`.
   */
  plan(): string {
    const table = this.table;
    return [
      `collection ${table}`,
      ...this._indexes.map(
        (i) =>
          `${i.unique === true ? 'unique ' : ''}index ix_${table}_${i.name} (${i.fields.join(', ')})${i.where === undefined ? '' : ' partial'}`,
      ),
    ].join(', ');
  }

  /** The record store, once started. */
  get store(): RecordStore {
    return this._ready().store;
  }

  /** The collection of the record store, once started. */
  get collection(): StoreCollection {
    return this._ready();
  }

  /**
   * Finds the record store and checks that it gives what the collection needs: the clock with a
   * TTL or claims, `expire` with a TTL, `claimDue` with claims. Then, unless `shouldCheck` is
   * `false`, makes the table and its indexes where `schemaSteps.isOnStart()` of `@leyyo/core` says
   * so (the feature's own `schemaOnStart`, else `SCHEMA_ON_START`; by default in `development` and
   * `test`, never in `staging`,
   * `production` or a run of `leyyo run`), with the retry of the schema step, and checks that the table or collection and its indexes exist (`StoreCollection.inspect`),
   * so a service started before `leyyo run core.schema` stops here instead of at its first write;
   * a store that cannot tell (the memory store, see the README) is not checked. Call it at
   * bootstrap, after the store connects; the first call of any other method finds the store too,
   * without the check.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability` and the errors of `table`.
   */
  async start(options: RecordStartOptions = {}): Promise<void> {
    const collection = this._ready();
    if (options.shouldCheck === false) {
      return;
    }
    if (schemaSteps.isOnStart(this.options.schemaOnStart?.())) {
      await this.ensure();
    }
    const state = await collection.inspect(this._storeIndexes());
    if (state === undefined) {
      return;
    }
    const table = this.table;
    this._reportChanged(collection, table, state.changed ?? []);
    const made = new Set(state.indexes.map((i) => i.toLowerCase()));
    const indexes = this._indexes
      .map((i) => `ix_${table}_${i.name}`)
      .filter((n) => !made.has(n.toLowerCase()));
    if (state.hasCollection && indexes.length === 0) {
      return;
    }
    const store = collection.store;
    throw new DeveloperError(
      'leyyo.record.missing-collection',
      state.hasCollection
        ? `The indexes ${indexes.join(', ')} of ${table} are missing in the record store ${store.name} (${store.tech})`
        : `The table or collection ${table} of ${this._label} is missing in the record store ${store.name} (${store.tech})`,
      {
        collection: this._label,
        table,
        connection: store.name,
        driver: store.tech,
        hasCollection: state.hasCollection,
        indexes,
        hint: 'System tables and their indexes are made by the schema command, never on connect; without them the first write fails on the database.',
        fix: `Run leyyo run core.schema (its step ${recordSchema.stepName(this.options.namespace, store.name)}) against this database before starting the service, or set SCHEMA_ON_START=true (a store with the option shouldCreateCollections, in development and tests, makes them too).`,
      },
    );
  }

  /**
   * Creates the table or collection and its indexes unless they exist, once; run by the schema step
   * of the collection (`leyyo run core.schema`) or at the start of a development run, never on
   * every connect. Pods that start together race for the same objects. The SQL stores settle that
   * race per statement themselves; for every other store a failed run goes again, up to 3 times in
   * all: the next finds what the other pod made. A failure that stays (a missing
   * permission) is thrown by the last try, a `DeveloperError` at once. Never in an open
   * transaction of the call.
   */
  async ensure(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this._ensureOnce();
        return;
      } catch (e) {
        if (e instanceof DeveloperError || attempt >= RACE_TRIES) {
          throw e;
        }
      }
    }
  }

  /**
   * Says, as a developer warning (`leyyo.record.changed.index`), which indexes exist with another definition than the store makes now
   * (`StoreSchemaState.changed`). The start goes on: such an index is correct, only slower than
   * the one the store would make, and neither `start` nor `ensure` drops an index that exists.
   */
  private _reportChanged(
    collection: StoreCollection,
    table: string,
    changed: readonly string[],
  ): void {
    if (changed.length === 0) {
      return;
    }
    const store = collection.store;
    developerWarnings.warn(
      'leyyo.record.changed.index',
      `The indexes ${changed.join(', ')} of ${table} were made with an older definition in the record store ${store.name} (${store.tech})`,
      {
        collection: this._label,
        table,
        connection: store.name,
        driver: store.tech,
        indexes: [...changed],
        hint: 'The statements of the store compare and sort by the expressions it indexes now; an index of older expressions stays correct but may not be used, so a find scans or sorts.',
        fix: `Drop these indexes in a migration (at a quiet time; a unique one stops guarding until it is back), then run leyyo run core.schema (its step ${recordSchema.stepName(this.options.namespace, store.name)}), which makes them again with the current definition. Nothing drops them for you.`,
      },
    );
  }

  /** Creates the table or collection and its indexes unless they exist. */
  private async _ensureOnce(): Promise<void> {
    const collection = this._ready();
    await collection.ensureCollection();
    await collection.ensureIndexes(this._storeIndexes());
  }

  /** The indexes as the store takes them: named `ix_{table}_{name}`. */
  private _storeIndexes(): StoreIndex[] {
    const table = this.table;
    return this._indexes.map((index) => ({
      name: `ix_${table}_${index.name}`,
      fields: index.fields,
      ...(index.unique === true ? { unique: true } : {}),
      ...(index.where === undefined ? {} : { where: index.where }),
    }));
  }

  /** The record of the key, or `undefined` (also when it expired). */
  async get(key: string): Promise<SystemRecord<T> | undefined> {
    return this._placed(async () => {
      const found = await this._ready().get(key);
      if (found === undefined || (await this._isExpired(found.value))) {
        return undefined;
      }
      return this._record(found);
    });
  }

  /**
   * Inserts the record unless one of the key is there: `isInserted` and the new record, or the one
   * that was there. An expired record there is removed first, under its revision. Two inserts of
   * one key at once that the database stops as a deadlock (MySQL) read again, as a taken key does.
   * Inside an open transaction the store joined, a deadlock ended that one: it comes out as the
   * database's error (`SqlDeadlockError`), and only the whole transaction may run again. The same
   * holds for every write of the collection.
   * @throws {StoreExistsError} When a unique index of the value is taken by another record.
   */
  async insertIfAbsent(key: string, value: T): Promise<RecordInsert<T>> {
    return this._placed(() => this._insertIfAbsent(key, value));
  }

  private async _insertIfAbsent(key: string, value: T): Promise<RecordInsert<T>> {
    const collection = this._ready();
    const check = collection.store.transactionCheck();
    for (let attempt = 1; ; attempt++) {
      check();
      try {
        const cas = await collection.insert(key, value);
        return { isInserted: true, record: { key, value, revision: cas ?? '' } };
      } catch (e) {
        if (!(this._isTakenKey(e) || this._isRace(e)) || attempt >= INSERT_TRIES) {
          throw e;
        }
      }
      // The insert met the row of now, which a plain read in an open transaction may not show.
      const found = await collection.getCurrent(key);
      if (found === undefined) {
        continue;
      }
      if (!(await this._isExpired(found.value))) {
        return { isInserted: false, record: this._record(found) };
      }
      check();
      await this._removeQuietly(collection, found);
    }
  }

  /**
   * Replaces the record at the revision it was read at; returns it with its new revision. A write
   * the database stopped as a deadlock runs again (it changed nothing), up to 3 times in all.
   * @throws {RecordConflictError} When the record is at another revision, or gone.
   */
  async update(key: string, value: T, revision: string): Promise<SystemRecord<T>> {
    const collection = this._ready();
    const cas = await this._placed(() =>
      this._conflicts(key, () => collection.replace(key, value, { cas: revision })),
    );
    return { key, value, revision: cas ?? '' };
  }

  /**
   * Removes the record at the revision it was read at; without a revision, as it is (a record
   * read with `select`, or one whose every revision may go). A deadlock runs again, as in `update`.
   * @throws {RecordConflictError} When the record is at another revision, or gone.
   */
  async remove(key: string, revision?: string): Promise<void> {
    const collection = this._ready();
    await this._placed(() =>
      this._conflicts(key, () =>
        collection.remove(key, revision === undefined ? {} : { cas: revision }),
      ),
    );
  }

  /**
   * Writes the record whether or not one of the key is there; returns it with its new revision.
   * A write that loses a race to another reads again and writes again, as `modify` does.
   * @throws {RecordConflictError} When other writers won 10 races in a row.
   * @throws {StoreExistsError} When a unique index of the value is taken by another record.
   */
  async upsert(key: string, value: T): Promise<SystemRecord<T>> {
    return this.modify(key, () => value);
  }

  /**
   * Reads the record, hands its value (`undefined` when it is missing or expired) to `change` and
   * writes what comes back under the revision it read: inserts it when the record was missing,
   * removes the record when `change` returns `undefined`. When another writer got there first,
   * it reads again and calls `change` again, so `change` is a pure function of the value it gets.
   * Counters, sets and other read-change-write steps go through it:
   * `modify(key, (v) => ({ count: (v?.count ?? 0) + 1 }))`. Returns the record written, or
   * `undefined` when nothing is there afterwards. Inside an open transaction the store joined, a
   * second read sees what other writers committed meanwhile too (`StoreCollection.getCurrent`).
   * @throws {RecordConflictError} When other writers won 10 races in a row.
   * @throws {StoreExistsError} When a unique index of the value is taken by another record.
   */
  async modify(key: string, change: (current: T | undefined) => T): Promise<SystemRecord<T>>;
  async modify(
    key: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<SystemRecord<T> | undefined>;
  async modify(
    key: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<SystemRecord<T> | undefined> {
    const check = this._transactionCheck();
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._modifyOnce(key, change, attempt > 1, check);
      } catch (e) {
        if (!(e instanceof RecordConflictError) || attempt >= MODIFY_TRIES) {
          throw e;
        }
        await retryTool.wait(retryTool.delayOf(MODIFY_RETRY, attempt));
      }
    }
  }

  /**
   * One read and one write of `modify`; a write that lost its race is a `RecordConflictError`.
   * After a lost race (`isAgain`) it reads the record as it is now (`getCurrent`), which in an open
   * transaction may take a lock; not at first, since MySQL locks the gap of a missing key and two
   * such locks end as a deadlock.
   */
  private async _modifyOnce(
    key: string,
    change: (current: T | undefined) => T | undefined,
    isAgain: boolean,
    check: () => void,
  ): Promise<SystemRecord<T> | undefined> {
    const found = await this._placed(async () => {
      const read = await (isAgain ? this._ready().getCurrent(key) : this._ready().get(key));
      return read === undefined || (await this._isExpired(read.value))
        ? undefined
        : this._record(read);
    });
    const next = change(found?.value);
    check();
    if (found === undefined) {
      if (next === undefined) {
        return undefined;
      }
      const inserted = await this.insertIfAbsent(key, next);
      if (!inserted.isInserted) {
        throw new RecordConflictError({ key, collection: this.table });
      }
      return inserted.record;
    }
    if (next === undefined) {
      await this.remove(key, found.revision);
      return undefined;
    }
    return this.update(key, next, found.revision);
  }

  /**
   * Inserts several records, each unless one of its key is there, as `insertIfAbsent` does; for the
   * areas that write many at once (outbox events, file chunks). On a store with transactions they
   * go in one, all or none; elsewhere one by one in order, so a failure leaves those before it.
   * A key given twice is inserted once. The results keep the order of the entries; they carry no
   * revision, which a store with transactions knows only after the commit. A transaction that lost
   * a race to another writer (a deadlock, a key taken meanwhile) wrote nothing and runs again, up
   * to 10 times in all with the waits of `modify`. Inside an open transaction the store joined
   * (`RecordStore.isInTransaction`) they are written once, as a part of it and still all or none, also
   * when the caller catches the error (`RecordStore.savepoint`): a deadlock ended that
   * transaction and is thrown, for its caller to run the whole of it again.
   * @throws {StoreExistsError} When a unique index of a value is taken by another record.
   * @throws {RecordConflictError} When other writers won 10 races in a row.
   */
  async insertMany(entries: readonly RecordEntry<T>[]): Promise<RecordTransactionInsert<T>[]> {
    if (entries.length === 0) {
      return [];
    }
    return this._placed(() =>
      this._ready().store.capabilities.hasTransactions
        ? this._insertManyIn(entries)
        : this._insertEach(entries),
    );
  }

  /** `insertIfAbsent` of each record, in order. */
  private async _insertEach(
    entries: readonly RecordEntry<T>[],
  ): Promise<RecordTransactionInsert<T>[]> {
    const check = this._ready().store.transactionCheck();
    const out: RecordTransactionInsert<T>[] = [];
    for (const e of entries) {
      check();
      const { isInserted, record } = await this._insertIfAbsent(e.key, e.value);
      out.push({ isInserted, value: record.value });
    }
    return out;
  }

  /** `insertMany` in the open transaction the store joined: undone as a whole when one fails. */
  private _insertJoined(entries: readonly RecordEntry<T>[]): Promise<RecordTransactionInsert<T>[]> {
    return entries.length === 1
      ? this._insertEach(entries)
      : this._ready().store.ownSavepoint(() => this._insertEach(entries));
  }

  /**
   * `insertMany` in one transaction, run again after a lost race; one after the other in the open
   * transaction the store joined, where nothing could be undone for a second run.
   */
  private async _insertManyIn(
    entries: readonly RecordEntry<T>[],
  ): Promise<RecordTransactionInsert<T>[]> {
    // Every writer takes the keys in one order: two that take the same keys in another order would
    // wait for each other, and PostgreSQL takes a second to see each such deadlock.
    const order = [...entries.keys()].sort((a, b) => {
      const [left = '', right = ''] = [entries[a]?.key, entries[b]?.key];
      return left < right ? -1 : left > right ? 1 : a - b;
    });
    const sorted = order.flatMap((index) => entries[index] ?? []);
    const isJoined = this._ready().store.isInTransaction;
    for (let attempt = 1; ; attempt++) {
      try {
        const written = isJoined
          ? await this._insertJoined(sorted)
          : await this.transaction((view) => view.insertMany(sorted));
        const out = [...written];
        for (const [at, index] of order.entries()) {
          const one = written[at];
          if (one !== undefined) {
            out[index] = one;
          }
        }
        return out;
      } catch (e) {
        const isLost = this._isRace(e) || this._isTakenKey(e) || e instanceof RecordConflictError;
        if (isJoined || !isLost) {
          throw e;
        }
        if (attempt >= MODIFY_TRIES) {
          throw e instanceof StoreAbortedError
            ? RecordConflictError.from(e, {
                key: e.params['key'] ?? entries[0]?.key,
                collection: this.table,
              })
            : e;
        }
      }
      await retryTool.wait(retryTool.delayOf(MODIFY_RETRY, attempt));
    }
  }

  /**
   * This collection inside a transaction of its store, opened with `store.transaction(...)` of
   * the record store; several collections of one store join the same transaction:
   * `recordStores.get().transaction(async (tx) => { await jobs.join(tx).upsert(...); ... })`.
   * @throws {DeveloperError} `leyyo.record.foreign-transaction` when the transaction is not one of
   * this collection's store.
   */
  join(tx: StoreTransaction): RecordTransactionView<T> {
    const collection = this._ready();
    const owner = RecordStore.ofTransaction(tx);
    if (owner !== collection.store) {
      throw new DeveloperError(
        'leyyo.record.foreign-transaction',
        `The record collection ${this.table} joins a transaction of another store`,
        {
          collection: this.table,
          connection: collection.store.name,
          driver: collection.store.tech,
          ...(owner === undefined ? {} : { transactionStore: owner.name }),
          hint: 'A record collection writes only in a transaction of its own record store, handed out by its transaction(...).',
          fix: `Open the transaction with recordStores.get('${collection.store.name}').transaction(...), or put the collections on one store.`,
        },
      );
    }
    const modify = (
      key: string,
      change: (current: T | undefined) => T | undefined,
    ): Promise<T | undefined> => this._txModify(tx, collection, key, change);
    const view: RecordTransactionView<T> = {
      get: async (key) => {
        const found = await this._txRead(tx, collection, key);
        return found?.isLive === true ? this._record(found.record) : undefined;
      },
      insertIfAbsent: async (key, value) => {
        const found = await this._txRead(tx, collection, key);
        if (found?.isLive === true) {
          return { isInserted: false, value: found.record.value as T };
        }
        if (found !== undefined) {
          await this._txConflicts(key, () => tx.remove(collection, found.record));
        }
        await tx.insert(collection, key, value);
        return { isInserted: true, value };
      },
      update: async (key, value, revision) => {
        const found = await this._txAt(tx, collection, key, revision);
        await this._txConflicts(key, () => tx.replace(collection, found, value));
      },
      remove: async (key, revision) => {
        const found = await this._txAt(tx, collection, key, revision);
        await this._txConflicts(key, () => tx.remove(collection, found));
      },
      upsert: async (key, value) => {
        await modify(key, () => value);
      },
      modify: modify as RecordTransactionView<T>['modify'],
      insertMany: async (entries) => {
        const out: RecordTransactionInsert<T>[] = [];
        for (const e of entries) {
          out.push(await view.insertIfAbsent(e.key, e.value));
        }
        return out;
      },
    };
    return view;
  }

  /**
   * Runs the work in a transaction of the store with this collection joined to it: either every
   * write of the work happens or none. Use `store.transaction(...)` and `join` for several
   * collections. A lost race, in the work or at the commit, is a `RecordConflictError`; nothing
   * runs again.
   * @throws {DeveloperError} `leyyo.record.store.no-transactions` when the store has none.
   */
  async transaction<R>(work: (view: RecordTransactionView<T>) => Promise<R>): Promise<R> {
    const store = this._ready().store;
    try {
      return await this._placed(() => store.transaction((tx) => work(this.join(tx))));
    } catch (e) {
      if (e instanceof StoreChangedError || e instanceof StoreMissingError) {
        throw RecordConflictError.from(e, { key: e.params['key'], collection: this.table });
      }
      throw e;
    }
  }

  /**
   * The records that match, on indexed fields only, without the expired ones; a page of them with
   * `offset`, only some fields with `select`.
   *
   * The pages of an ordered find never skip or repeat a record that did not change: the key of the
   * record is the last term of every order, in every store, so records with equal `orderBy` values
   * keep one place. A record that is written, inserted or removed between two pages may still move
   * the ones after it by a place, as in every list read by `offset`; a loop over a set that changes
   * reads its pages by `after` instead (the place of the last record read), which nothing moves. A
   * find without an `orderBy` promises no order, and so no stable pages: no sort is added to it.
   * @throws {DeveloperError} `leyyo.record.not-indexed`, `leyyo.record.invalid-limit`,
   * `leyyo.record.store.invalid-after`.
   */
  async find(query: RecordQuery): Promise<SystemRecord<T>[]> {
    return this._placed(() => this._find(query));
  }

  private async _find(query: RecordQuery): Promise<SystemRecord<T>[]> {
    this._limit(query.limit);
    this._offset(query.offset);
    const where = query.where ?? [];
    this._onIndexes([...where.map((c) => c.path), ...(query.orderBy ?? []).map((o) => o.path)]);
    const live = await this._live();
    const found = await this._ready().find({
      where: [...where, ...live],
      ...(query.orderBy === undefined ? {} : { orderBy: query.orderBy }),
      limit: query.limit,
      ...(query.offset === undefined ? {} : { offset: query.offset }),
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.select === undefined ? {} : { select: query.select }),
      isConsistent: true,
    });
    return found.map((r) => this._record(r));
  }

  /**
   * How many records match, on indexed fields only, without the expired ones: the total of a paged
   * list.
   * @throws {DeveloperError} `leyyo.record.not-indexed`.
   */
  async count(where: readonly StoreCondition[] = []): Promise<number> {
    this._onIndexes(where.map((c) => c.path));
    return this._placed(async () => {
      const live = await this._live();
      return this._ready().count([...where, ...live], { isConsistent: true });
    });
  }

  /**
   * Claims up to `limit` due records for `leaseMs`: atomically, so no record goes to two claimers
   * at once; each comes back with the token and the until written, and its new revision. A claim
   * that ran out may be claimed again.
   * @throws {DeveloperError} `leyyo.record.no-claims`, `leyyo.record.not-indexed`,
   * `leyyo.record.invalid-limit`, `leyyo.record.store.invalid-claim`.
   */
  async claimDue(options: RecordClaimOptions): Promise<SystemRecord<T>[]> {
    return this._placed(() => this._claimDue(options));
  }

  private async _claimDue(options: RecordClaimOptions): Promise<SystemRecord<T>[]> {
    const paths = this.options.claims;
    if (paths === undefined) {
      throw new DeveloperError(
        'leyyo.record.no-claims',
        `The record collection ${this._label} has no claims`,
        {
          collection: this._label,
          hint: 'claimDue reads the due field and writes the token and until fields the collection names.',
          fix: "Define the collection with claims: { due: 'dueAt', token: 'claim', until: 'claimUntil' }.",
        },
      );
    }
    this._limit(options.limit);
    const where = options.where ?? [];
    this._onIndexes(where.map((c) => c.path));
    const check = this._ready().store.transactionCheck();
    const now = options.now ?? (await this.now());
    check();
    const live = this.options.ttl === undefined ? [] : this._liveAt(this.options.ttl, now);
    const found = await this._ready().claimDue({
      paths,
      where: [...where, ...live],
      now,
      token: options.token ?? randomUUID(),
      until: now + options.leaseMs,
      limit: options.limit,
    });
    return found.map((r) => this._record(r));
  }

  /**
   * Removes the expired records, or with `field` those whose time there is at or before `now`; how
   * many went (`-1` when the store does not say).
   * @throws {DeveloperError} `leyyo.record.no-ttl`, `leyyo.record.not-indexed`,
   * `leyyo.record.store.no-capability`.
   */
  async expire(options: RecordExpireOptions = {}): Promise<number> {
    const ttl = options.field ?? this.options.ttl;
    if (ttl === undefined) {
      throw new DeveloperError(
        'leyyo.record.no-ttl',
        `The record collection ${this._label} has no TTL`,
        {
          collection: this._label,
          hint: 'expire removes the records whose TTL field passed; the collection names none, nor did the call.',
          fix: "Define the collection with ttl: 'expiresAt', or name an indexed field: expire({ field: 'atMs' }).",
        },
      );
    }
    this._onIndexes([ttl]);
    const collection = this._ready();
    return this._placed(async () => {
      const check = collection.store.transactionCheck();
      const now = options.now ?? (await this.now());
      check();
      return collection.expire(ttl, now);
    });
  }

  /**
   * The store's clock in milliseconds since the epoch, read at most `clockRefreshMs` ago (halfway
   * through the call) and counted on by the monotonic clock of the process, so a step of its wall
   * clock moves no TTL or lease; such a step makes it read the store's clock again.
   */
  async now(): Promise<number> {
    const store = this._ready().store;
    const refreshMs = this.options.clockRefreshMs ?? DEFAULT_CLOCK_REFRESH_MS;
    const last = this._clock;
    if (last !== undefined) {
      const passedMs = performance.now() - last.monotonicMs;
      const isStepped = Math.abs(Date.now() - last.wallMs - passedMs) > CLOCK_STEP_MS;
      if (passedMs < refreshMs && !isStepped) {
        return last.storeMs + Math.floor(passedMs);
      }
    }
    const sentAt = performance.now();
    const storeMs = await store.now();
    const halfMs = (performance.now() - sentAt) / 2;
    this._clock = {
      storeMs,
      wallMs: Date.now() - halfMs,
      monotonicMs: sentAt + halfMs,
    };
    return storeMs;
  }

  /**
   * Runs a read or a write where the collection keeps its records: in the open transaction of the
   * call, or outside it for `shouldJoinTransaction: false`.
   */
  private _placed<R>(work: () => Promise<R>): Promise<R> {
    return this.options.shouldJoinTransaction === false
      ? this._ready().store.outsideTransaction(work)
      : work();
  }

  /** `RecordStore.transactionCheck` of the call; nothing for a collection that joins no transaction. */
  private _transactionCheck(): () => void {
    return this.options.shouldJoinTransaction === false
      ? () => undefined
      : this._ready().store.transactionCheck();
  }

  private get _label(): string {
    return `${this.options.namespace}.${this.options.name}`;
  }

  /** The table and index names with a prefix, checked for their form and length. */
  private _names(prefix: string): { readonly table: string } {
    const { namespace, name } = this.options;
    const table = `${prefix}${namespace}_${name}`;
    const indexes = this._indexes.map((i) => `ix_${table}_${i.name}`);
    const parts = [namespace, name, ...this._indexes.map((i) => i.name)];
    const long = [table, ...indexes].filter((n) => n.length > RECORD_MAX_NAME);
    if (!parts.every((p) => SNAKE.test(p)) || long.length > 0) {
      throw new DeveloperError(
        'leyyo.record.invalid-name',
        `The names of the record collection ${namespace}.${name} are snake_case and at most ${String(RECORD_MAX_NAME)} characters with the prefix`,
        {
          namespace,
          name,
          prefix,
          long,
          hint: 'Tables, collections and indexes are named {prefix}{namespace}_{name} and ix_{table}_{index}; the shortest limit of the databases is 63 characters (PostgreSQL).',
          fix: "Use short snake_case names: { namespace: 'delayed', name: 'jobs' } makes leyyo_delayed_jobs.",
        },
      );
    }
    return { table };
  }

  /** The collection of the store, found and checked on first use. */
  private _ready(): StoreCollection {
    if (this._collection === undefined) {
      const store = recordStores.get(this.options.store);
      store.needDurability(this.options.durability ?? 'durable', this._label);
      if (this.options.ttl !== undefined || this.options.claims !== undefined) {
        store.need('clock');
      }
      if (this.options.ttl !== undefined) {
        store.need('expire');
      }
      if (this.options.claims !== undefined) {
        store.need('claimDue');
      }
      this._collection = store.collection(this.table);
    }
    return this._collection;
  }

  /** Reads a record in the transaction, with whether it is live (not expired). */
  private async _txRead(
    tx: StoreTransaction,
    collection: StoreCollection,
    key: string,
  ): Promise<{ readonly record: StoreRecord; readonly isLive: boolean } | undefined> {
    const record = await tx.get(collection, key);
    if (record === undefined) {
      return undefined;
    }
    return { record, isLive: !(await this._isExpired(record.value)) };
  }

  /** The live record of the key at `revision` (any revision without one), or a conflict. */
  private async _txAt(
    tx: StoreTransaction,
    collection: StoreCollection,
    key: string,
    revision: string | undefined,
  ): Promise<StoreRecord> {
    const found = await this._txRead(tx, collection, key);
    if (
      found?.isLive !== true ||
      (revision !== undefined && (found.record.cas ?? '') !== revision)
    ) {
      throw new RecordConflictError({ key, collection: this.table });
    }
    return found.record;
  }

  /** One read and one write of `modify` in a transaction. */
  private async _txModify(
    tx: StoreTransaction,
    collection: StoreCollection,
    key: string,
    change: (current: T | undefined) => T | undefined,
  ): Promise<T | undefined> {
    const found = await this._txRead(tx, collection, key);
    const next = change(found?.isLive === true ? (found.record.value as T) : undefined);
    if (found === undefined) {
      if (next !== undefined) {
        await tx.insert(collection, key, next);
      }
      return next;
    }
    if (next === undefined) {
      await this._txConflicts(key, () => tx.remove(collection, found.record));
      return undefined;
    }
    await this._txConflicts(key, () => tx.replace(collection, found.record, next));
    return next;
  }

  /** A write in a transaction: a moved or missing record is a `RecordConflictError`. */
  private async _txConflicts(key: string, call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (e) {
      if (e instanceof StoreChangedError || e instanceof StoreMissingError) {
        throw RecordConflictError.from(e, { key, collection: this.table });
      }
      throw e;
    }
  }

  private _record(found: StoreRecord): SystemRecord<T> {
    return { key: found.key, value: found.value as T, revision: found.cas ?? '' };
  }

  /** Whether the TTL field of a body passed. */
  private async _isExpired(value: StoreValue): Promise<boolean> {
    const ttl = this.options.ttl;
    if (ttl === undefined) {
      return false;
    }
    const at = this._at(value, ttl);
    return typeof at === 'number' && at <= (await this.now());
  }

  /** The conditions of a record that has not expired, or none without a TTL. */
  private async _live(): Promise<StoreWhere[]> {
    const ttl = this.options.ttl;
    return ttl === undefined ? [] : this._liveAt(ttl, await this.now());
  }

  private _liveAt(ttl: string, now: number): StoreWhere[] {
    return [
      {
        or: [
          [{ path: ttl, op: 'undefined' }],
          [{ path: ttl, op: 'null' }],
          [{ path: ttl, op: 'gt', values: [now] }],
        ],
      },
    ];
  }

  private _at(value: StoreValue, path: string): unknown {
    let current: unknown = value;
    for (const segment of path.split('.')) {
      if (typeof current !== 'object' || current === null) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return current;
  }

  private async _removeQuietly(collection: StoreCollection, found: StoreRecord): Promise<void> {
    try {
      await collection.remove(found.key, found.cas === undefined ? {} : { cas: found.cas });
    } catch (e) {
      if (!(e instanceof StoreChangedError || e instanceof StoreMissingError)) {
        throw e;
      }
    }
  }

  /**
   * Runs a write by revision: a deadlock runs it again (up to 3 times in all), a stale or missing
   * revision is a `RecordConflictError`.
   */
  private async _conflicts<R>(key: string, call: () => Promise<R>): Promise<R> {
    const check = this._ready().store.transactionCheck();
    for (let attempt = 1; ; attempt++) {
      check();
      try {
        return await call();
      } catch (e) {
        if (e instanceof StoreChangedError || e instanceof StoreMissingError) {
          throw RecordConflictError.from(e, { key, collection: this.table });
        }
        if (!this._isRace(e) || attempt >= RACE_TRIES) {
          throw e;
        }
      }
    }
  }

  /**
   * Whether the database stopped a write against another one at once and rolled it back, so it
   * may run again (`StoreAbortedError`: MySQL stops one of two inserts of one key so). A conflict
   * of the store's own (a taken key, a moved or missing revision) is none.
   */
  private _isRace(e: unknown): boolean {
    return e instanceof StoreAbortedError;
  }

  /** Whether the insert failed on its key, not on a unique index of its value. */
  private _isTakenKey(e: unknown): boolean {
    return e instanceof StoreExistsError && e.params['index'] === undefined;
  }

  private _offset(offset: number | undefined): void {
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
      throw new DeveloperError(
        'leyyo.record.invalid-offset',
        `The offset of a query of ${this._label} is a whole number from 0`,
        {
          collection: this._label,
          offset,
          hint: 'offset is how many matching records a page skips.',
          fix: 'Pass a whole number, e.g. { limit: 20, offset: 40, orderBy: [...] }, or leave it out.',
        },
      );
    }
  }

  private _limit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RECORD_MAX_LIMIT) {
      throw new DeveloperError(
        'leyyo.record.invalid-limit',
        `A query of ${this._label} reads 1 to ${String(RECORD_MAX_LIMIT)} records`,
        {
          collection: this._label,
          limit,
          hint: 'System records are read in bounded batches, so one call never reads a whole table.',
          fix: 'Give a limit, e.g. { limit: 100 }, and read the next batch after handling this one.',
        },
      );
    }
  }

  private _onIndexes(paths: readonly string[]): void {
    const missing = paths.filter((p) => !this._indexed.has(p));
    if (missing.length > 0) {
      throw new DeveloperError(
        'leyyo.record.not-indexed',
        `${this._label} is queried by fields of no index: ${missing.join(', ')}`,
        {
          collection: this._label,
          fields: missing,
          hint: 'A query of system records runs on an index on every database, so it never scans the table.',
          fix: "Add an index with the fields to the collection: indexes: [{ name: 'state', fields: ['state'] }].",
        },
      );
    }
  }
}
