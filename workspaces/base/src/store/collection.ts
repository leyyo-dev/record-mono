import { BaseError, DeveloperError, logger, MultipleError } from '@leyyo/core';
import { StoreChangedError } from './errors/store-changed.error.ts';
import { StoreFailedError } from './errors/store-failed.error.ts';
import { StoreMissingError } from './errors/store-missing.error.ts';
import { StoreUnavailableError } from './errors/store-unavailable.error.ts';
import { storeMatcher } from './matcher.ts';
import { storePatcher } from './patcher.ts';
import {
  storeCheck,
  type StoreCondition,
  type StoreGroupQuery,
  type StoreGroupResult,
  type StoreQuery,
  type StoreWhere,
} from './query.ts';
import type { RecordStore } from './store.ts';
import { FQN } from '../leyyo/namespace.ts';

const log = logger.named(FQN.of('StoreCollection'));

/** The body of a stored record: a JSON object. */
export type StoreValue = Record<string, unknown>;

/** A record as read: its key, its body and the CAS that guards the next write. */
export interface StoreRecord {
  readonly key: string;
  readonly value: StoreValue;
  /** Changes on every write; `replace`, `patch` and `remove` refuse a stale one. */
  readonly cas?: string;
}

/** Guards a write: it fails with `StoreChangedError` when the record's CAS differs. */
export interface StoreWriteOptions {
  readonly cas?: string;
}

/** Fields to write and to remove in one `patch`; paths are dotted. */
export interface StorePatch {
  readonly set?: Readonly<Record<string, unknown>>;
  readonly unset?: readonly string[];
}

/** A counter step: `delta` is added; a missing counter starts at `initial`. */
export interface StoreIncrement {
  readonly delta?: number;
  readonly initial?: number;
}

/** A secondary index: its fields in order and, for a partial one, its conditions. */
export interface StoreIndex {
  readonly name: string;
  readonly fields: readonly string[];
  readonly where?: readonly StoreCondition[];
  /**
   * No two records (that match `where`) have the same values of the fields; a record missing one
   * of them is left out. A write that breaks it fails with `StoreExistsError`, the index in its
   * params. Only stores with `hasUniqueIndexes` take it.
   */
  readonly unique?: boolean;
  /**
   * The one field holds a list, and the index is over its elements (a multikey or inverted index),
   * for `intersects` and `includes`: a GIN index on PostgreSQL, a multi-valued index on MySQL, a
   * multivalue index on Oracle, a multikey index on MongoDB, an array index (`DISTINCT ARRAY`) on
   * Couchbase. A store that cannot index elements (SQL Server) or indexes them by itself
   * (Firestore, Cosmos DB) makes nothing.
   * Never unique, never partial.
   */
  readonly isList?: boolean;
  /**
   * The index serves pages in a descending order (from the newest on). Couchbase reads an index in
   * its own direction only and makes every key of it `DESC`; the other stores read an index
   * backward, so they make the same index as without it. Never with `isList`.
   */
  readonly isDescending?: boolean;
}

/** What exists of a collection in its store (`StoreCollection.inspect`). */
export interface StoreSchemaState {
  /** Whether the collection (the table, the container) exists. */
  readonly hasCollection: boolean;
  /** The names of the indexes of the collection that exist; empty without the collection. */
  readonly indexes: readonly string[];
  /**
   * The names of the indexes given to `inspect` that exist with another definition than the store
   * makes for them now (an index made by an older version of the store: other expressions, no key
   * at its end). Such an index is still correct, but the statements of the store may not use it.
   * Left out by a store that cannot compare definitions.
   */
  readonly changed?: readonly string[];
}

/** The fields of a record that `claimDue` reads and writes; dotted paths. */
export interface StoreClaimPaths {
  /** The time the record is due, in milliseconds since the epoch. */
  readonly due: string;
  /** The token of the claimer that holds the record; written by the claim. */
  readonly token: string;
  /** Until when the claim holds, in milliseconds since the epoch; written by the claim. */
  readonly until: string;
}

/**
 * What `claimDue` claims: up to `limit` records whose `due` is at or before `now`, whose claim is
 * missing, `null` or ran out (`until` at or before `now`) and that match `where`, the earliest due
 * first; each gets `token` and `until`.
 */
export interface StoreClaim {
  readonly paths: StoreClaimPaths;
  readonly where?: readonly StoreWhere[];
  /** The time of the claim (the store's clock, `RecordStore.now`). */
  readonly now: number;
  readonly token: string;
  /** Until when the claim holds; after `now`. */
  readonly until: number;
  /** At most this many records, 1 to `STORE_MAX_CLAIM`. */
  readonly limit: number;
}

/** The most records one `claimDue` takes. */
export const STORE_MAX_CLAIM = 1000;

/** How many expired records the sweep of `expire` reads at once. */
const SWEEP_BATCH = 200;
/** How many times the CAS loop of `claimDue` reads again after it lost records to others. */
const CLAIM_ROUNDS = 3;

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_KEY_BYTES = 250;

/**
 * A collection (a table) of a record store. Adapters extend it and implement the protected
 * methods, answering every query themselves; the public methods check keys, values and queries and
 * turn unknown failures into `StoreFailedError`. Adapters throw `StoreExistsError`,
 * `StoreChangedError`, `StoreMissingError`, `StoreAbortedError` and `StoreUnavailableError`
 * themselves.
 */
export abstract class StoreCollection<N = unknown> {
  /** The name of the collection in its store; snake_case. */
  readonly name: string;
  /** The store it belongs to. */
  readonly store: RecordStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  protected constructor(store: RecordStore, name: string) {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-collection',
        `A collection name is letters, digits and underscores, starting with a letter: ${name}`,
        {
          name,
          hint: 'Collection names become table and collection names in every store; snake_case works in all of them without quoting.',
          fix: "Use a snake_case name in the repository options: { collection: 'order_items' }.",
        },
      );
    }
    this.store = store;
    this.name = name;
  }

  /** The object of the adapter's library (a collection, a table name, ...). */
  abstract get native(): N;

  /** The record of the key, or `undefined`. */
  async get(key: string): Promise<StoreRecord | undefined> {
    this._key(key);
    return this._guarded('get', () => this.readOne(key));
  }

  /**
   * The record of the key as it is now, or `undefined`. In an open transaction the store joined
   * (`RecordStore.isInTransaction`) a plain read may show the state of its first read (MySQL's
   * `REPEATABLE READ`), without what other writers committed since, while a write meets the row of
   * now: there the row is read with a lock, held until the end of that transaction. Elsewhere it
   * is `get`.
   */
  async getCurrent(key: string): Promise<StoreRecord | undefined> {
    this._key(key);
    return this._guarded('get', () => this.readCurrent(key));
  }

  /** The records of the keys, in their order; `undefined` for each missing one. */
  async getMany(keys: readonly string[]): Promise<(StoreRecord | undefined)[]> {
    keys.forEach((k) => {
      this._key(k);
    });
    if (keys.length === 0) {
      return [];
    }
    return this._guarded('getMany', () => this.readMany(keys));
  }

  /** Whether a record of the key exists. */
  async exists(key: string): Promise<boolean> {
    this._key(key);
    return this._guarded('exists', () => this.checkExists(key));
  }

  /**
   * Writes a new record; returns its CAS.
   * @throws {StoreExistsError} When the key is taken.
   */
  async insert(key: string, value: StoreValue): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._written('insert', () => this.writeNew(key, value));
  }

  /**
   * Replaces a record; returns its new CAS.
   * @throws {StoreMissingError} When there is none.
   * @throws {StoreChangedError} When `cas` is given and differs.
   */
  async replace(
    key: string,
    value: StoreValue,
    options: StoreWriteOptions = {},
  ): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._written('replace', () => this.writeReplace(key, value, options));
  }

  /** Writes a record whether or not it exists; returns its CAS. */
  async upsert(key: string, value: StoreValue): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._written('upsert', () => this.writeUpsert(key, value));
  }

  /**
   * Writes and removes fields of a record; a field to remove that is missing is fine. Returns the
   * new CAS.
   * @throws {StoreMissingError} When there is no record.
   * @throws {StoreChangedError} When `cas` is given and differs.
   */
  async patch(
    key: string,
    patch: StorePatch,
    options: StoreWriteOptions = {},
  ): Promise<string | undefined> {
    this._key(key);
    Object.keys(patch.set ?? {}).forEach((p) => storeCheck.path(p));
    (patch.unset ?? []).forEach((p) => storeCheck.path(p));
    return this._written('patch', () => this.writePatch(key, patch, options));
  }

  /**
   * Removes a record.
   * @throws {StoreMissingError} When there is none.
   * @throws {StoreChangedError} When `cas` is given and differs.
   */
  async remove(key: string, options: StoreWriteOptions = {}): Promise<void> {
    this._key(key);
    await this._written('remove', () => this.writeRemove(key, options));
  }

  /**
   * Adds to a counter atomically and returns the new value; for numeric ids. Inside an open
   * transaction of an SQL database it still counts outside it, on a second connection of the pool:
   * a pool with no connection to spare for it fails (`leyyo.record.sql.pool-too-small`). Never
   * write the counter's record in that transaction (to seed it): its lock would hold the counter
   * back, so it is refused (`leyyo.record.sql.counter-in-transaction`).
   * @throws {DeveloperError} `leyyo.record.store.invalid-increment`, and the two above.
   */
  async increment(key: string, step: StoreIncrement = {}): Promise<number> {
    this._key(key);
    const delta = step.delta ?? 1;
    const initial = step.initial ?? 1;
    if (![delta, initial].every((n) => Number.isSafeInteger(n) && n >= 0) || delta === 0) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-increment',
        'A counter step is a positive integer and its start a non-negative one',
        {
          collection: this.name,
          delta,
          initial,
          hint: 'A counter only grows (it makes numeric ids), so it moves by a positive step from a non-negative start.',
          fix: 'Call increment(key, { delta: 1, initial: 1 }) or leave both out (1 and 1).',
        },
      );
    }
    return this._guarded('increment', () => this.writeIncrement(key, delta, initial));
  }

  /**
   * The records that match the query; with `select`, only those paths of each record (pushed
   * down where the driver can, `canSelectNatively`, else left out here after reading).
   */
  async find(query: StoreQuery = {}): Promise<StoreRecord[]> {
    storeCheck.query(query);
    const records = await this._guarded('find', () => this.readQuery(query));
    this._placed(query, records);
    const select = query.select;
    return select === undefined || this.canSelectNatively
      ? records
      : records.map((r) => ({ ...r, value: storeMatcher.project(r.value, select) }));
  }

  /**
   * Refuses a page asked `after` a place that holds the record of the place itself: the records
   * of such a page come strictly after it, so a store that answers it there did not read `after`,
   * and the loop that asks the next page by the last record of each would get its first page for
   * ever. Told by the key and, of that one record, the order values of the place (a record
   * written again since, whose values moved it behind the place, belongs to the page). Both are
   * exact in every store; the order of the other records is not compared, because a store sorts
   * some values its own way (a missing field and `null` at one place, a long string by its
   * start), and a store that is right must never be refused. With a `select` that leaves the
   * order paths out the values are not there to compare, and nothing is told.
   * @throws {DeveloperError} `leyyo.record.store.ignored-after`.
   */
  private _placed(query: StoreQuery, records: readonly StoreRecord[]): void {
    const { after } = query;
    if (after === undefined) {
      return;
    }
    const orderBy = query.orderBy ?? [];
    const { select } = query;
    const isOrderRead =
      select === undefined ||
      orderBy.every((o) => select.some((s) => o.path === s || o.path.startsWith(`${s}.`)));
    const placed = isOrderRead ? records.find((r) => r.key === after.key) : undefined;
    if (placed === undefined || storeMatcher.comparePlace(placed.value, after, orderBy) !== 0) {
      return;
    }
    throw new DeveloperError(
      'leyyo.record.store.ignored-after',
      `The find of the store ${this.store.name} (${this.store.tech}) ignores after: a page asked after a place of ${this.name} came with the record of the place`,
      {
        connection: this.store.name,
        driver: this.store.tech,
        collection: this.name,
        orderBy: (query.orderBy ?? []).map((o) => o.path),
        hint: 'A page by after holds only the records strictly after the place, in the order of the query; a store that reads no after answers the first page again, and a loop over the pages never ends.',
        fix: 'In readQuery of the store collection, answer query.after: keep the records after the place (storeMatcher.comparePlace for the order values, then the key in the direction of storeMatcher.keyDirection), as the memory store of @leyyo/record/testing does.',
      },
    );
  }

  /** How many records match the conditions. */
  async count(
    where: readonly StoreWhere[] = [],
    options: Pick<StoreQuery, 'isConsistent'> = {},
  ): Promise<number> {
    storeCheck.query({ where });
    return this._guarded('count', () => this.readCount(where, options.isConsistent === true));
  }

  /**
   * The groups of the records that match: their keys, their values and how many there are.
   * @throws {DeveloperError} `leyyo.record.store.invalid-group` and the errors of `find`'s checks.
   */
  async aggregate(query: StoreGroupQuery): Promise<StoreGroupResult> {
    storeCheck.group(query);
    return this._guarded('aggregate', () => this.readGroups(query));
  }

  /**
   * Claims the due records atomically: no record goes to two claimers whose claims overlap. The
   * records come back as written, with their new CAS. Native where the store has it
   * (`recordCapabilities.claimDue`), else a compare-and-set loop.
   * @throws {DeveloperError} `leyyo.record.store.no-capability`, `leyyo.record.store.invalid-claim`
   * and the errors of `find`'s checks.
   */
  async claimDue(claim: StoreClaim): Promise<StoreRecord[]> {
    this.store.need('claimDue');
    this._claim(claim);
    return this._written('claimDue', () => this.writeClaim(claim));
  }

  /**
   * Removes the records whose field at `path` (milliseconds since the epoch) is at or before
   * `now`; returns how many went, or `-1` when the database does not say (a TTL index). Native
   * where the store has it (`recordCapabilities.expire`), else a sweep that removes each under its
   * CAS, so a record written again meanwhile stays.
   * @throws {DeveloperError} `leyyo.record.store.no-capability`, `leyyo.record.store.invalid-path`.
   */
  async expire(path: string, now: number): Promise<number> {
    this.store.need('expire');
    storeCheck.path(path);
    return this._written('expire', () => this.writeExpire(path, now));
  }

  /**
   * Creates the collection (a table, a container) unless it exists; run by a command
   * (`leyyo run entity.schema`), never on connect. A store without such objects does nothing.
   *
   * `indexes` are the ones `ensureIndex` is called for next: a store that builds an index faster
   * with a new collection than on an existing one makes them along with it (DynamoDB), the others
   * ignore them. They never replace `ensureIndex`.
   */
  async ensureCollection(indexes: readonly StoreIndex[] = []): Promise<void> {
    await this._guarded('ensureCollection', () => this.writeCollection(indexes));
  }

  /**
   * Creates the index unless it exists; run by a command, never on connect.
   * @throws {DeveloperError} `leyyo.record.store.invalid-index`,
   * `leyyo.record.store.invalid-list-index`, `leyyo.record.store.no-unique-indexes`.
   * @throws {StoreExistsError} When a unique index finds records that break it.
   */
  async ensureIndex(index: StoreIndex): Promise<void> {
    if (!NAME.test(index.name) || index.fields.length === 0) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-index',
        `The index ${index.name} of ${this.name} has a valid name and at least one field`,
        {
          collection: this.name,
          name: index.name,
          hint: 'Index names become object names in every store (snake_case), and an index without a field indexes nothing.',
          fix: "Give a snake_case name and the indexed paths: ensureIndex({ name: 'ix_orders_status', fields: ['status'] }).",
        },
      );
    }
    index.fields.forEach((f) => storeCheck.path(f));
    storeCheck.query({ where: index.where ?? [] });
    if (
      index.isList === true &&
      (index.fields.length !== 1 ||
        index.unique === true ||
        index.isDescending === true ||
        (index.where ?? []).length > 0)
    ) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-list-index',
        `The list index ${index.name} of ${this.name} has one field, is not unique and has neither conditions nor a direction`,
        {
          collection: this.name,
          name: index.name,
          fields: index.fields,
          hint: 'An index over the elements of a list takes one list field; stores index no other fields, no uniqueness, no conditions and no direction with it.',
          fix: "Give the list field alone: ensureIndex({ name: 'ix_items_tags', fields: ['tags'], isList: true }).",
        },
      );
    }
    if (index.unique === true && !this.store.capabilities.hasUniqueIndexes) {
      throw new DeveloperError(
        'leyyo.record.store.no-unique-indexes',
        `The record store ${this.store.name} (${this.store.tech}) enforces no unique indexes`,
        {
          connection: this.store.name,
          driver: this.store.tech,
          name: index.name,
          hint: 'A unique index here would not be enforced by the store; repositories keep unique values with their own unique keys.',
          fix: 'Drop unique: true from the index (use @Unique() on the entity field), or use a store whose driver enforces unique indexes.',
        },
      );
    }
    await this._guarded('ensureIndex', () => this.writeIndex(index));
  }

  /**
   * Creates the indexes unless they exist: all at once where the store takes that and is faster
   * for it (`capabilities.hasConcurrentIndexes`), else one after the other in their order. Made at
   * once, one that fails does not stop the others: the error comes after all of them ended.
   * @throws {DeveloperError} The first one of the failed indexes, before any other error.
   * @throws {MultipleError} When several indexes made at once failed, none as a developer error.
   */
  async ensureIndexes(indexes: readonly StoreIndex[]): Promise<void> {
    if (this.store.capabilities.hasConcurrentIndexes !== true) {
      for (const index of indexes) {
        await this.ensureIndex(index);
      }
      return;
    }
    const results = await Promise.allSettled(indexes.map((index) => this.ensureIndex(index)));
    const errors = results.flatMap((r): unknown[] => (r.status === 'rejected' ? [r.reason] : []));
    if (errors.length > 0) {
      throw (
        errors.find((e) => e instanceof DeveloperError) ??
        (errors.length === 1 ? errors[0] : MultipleError.of(errors))
      );
    }
  }

  /**
   * What exists of the collection and its indexes, read cheaply from the database's catalog, so a
   * start can stop before the first write meets a missing table; `undefined` when the store cannot
   * tell (it makes a collection on first use, or has no cheap way to ask). Never creates anything.
   * With `indexes` (as given to `ensureIndex`), a store that can compare definitions also says
   * which of them exist with another definition (`StoreSchemaState.changed`); it never drops or
   * recreates one.
   */
  async inspect(indexes?: readonly StoreIndex[]): Promise<StoreSchemaState | undefined> {
    return this._guarded('inspect', () => this.readSchema(indexes));
  }

  /** Reads a record. */
  protected abstract readOne(key: string): Promise<StoreRecord | undefined>;
  /** Reads a record for `getCurrent`; `readOne` by default. */
  protected readCurrent(key: string): Promise<StoreRecord | undefined> {
    return this.readOne(key);
  }
  /** Reads records in the order of the keys. */
  protected abstract readMany(keys: readonly string[]): Promise<(StoreRecord | undefined)[]>;
  /** Checks a key. */
  protected abstract checkExists(key: string): Promise<boolean>;
  /** Inserts; throws `StoreExistsError`. */
  protected abstract writeNew(key: string, value: StoreValue): Promise<string | undefined>;
  /** Replaces; throws `StoreMissingError` and `StoreChangedError`. */
  protected abstract writeReplace(
    key: string,
    value: StoreValue,
    options: StoreWriteOptions,
  ): Promise<string | undefined>;
  /** Upserts. */
  protected abstract writeUpsert(key: string, value: StoreValue): Promise<string | undefined>;
  /** Patches; throws `StoreMissingError` and `StoreChangedError`. */
  protected abstract writePatch(
    key: string,
    patch: StorePatch,
    options: StoreWriteOptions,
  ): Promise<string | undefined>;
  /** Removes; throws `StoreMissingError` and `StoreChangedError`. */
  protected abstract writeRemove(key: string, options: StoreWriteOptions): Promise<void>;
  /** Increments a counter. */
  protected abstract writeIncrement(key: string, delta: number, initial: number): Promise<number>;
  /**
   * Whether `readQuery` applies `StoreQuery.select` itself (in the database); else the base
   * leaves the other paths out after reading. `false` by default.
   */
  protected readonly canSelectNatively: boolean = false;
  /**
   * Runs a checked query: the conditions, the order (ended with the key of the record, `storeMatcher.keyDirection`),
   * the window, and the keyset page of `StoreQuery.after` (the records strictly after the place in
   * that order). Every store reads the page itself; the base has no second way.
   */
  protected abstract readQuery(query: StoreQuery): Promise<StoreRecord[]>;
  /** Counts with checked conditions. */
  protected abstract readCount(
    where: readonly StoreWhere[],
    isConsistent: boolean,
  ): Promise<number>;
  /** Groups with a checked query. */
  protected abstract readGroups(query: StoreGroupQuery): Promise<StoreGroupResult>;
  /** Creates the collection unless it exists. */
  protected abstract writeCollection(indexes: readonly StoreIndex[]): Promise<void>;

  /**
   * Reads what exists of the collection and its indexes; `undefined` by default, for a store that
   * cannot tell. Adapters with a catalog override it; `indexes` are the ones whose definitions the
   * caller wants compared (`StoreSchemaState.changed`).
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; adapters override it
  protected readSchema(_indexes?: readonly StoreIndex[]): Promise<StoreSchemaState | undefined> {
    return Promise.resolve(undefined);
  }

  /** The conditions of a due record that nobody holds now, for a checked claim. */
  protected claimWhere(claim: StoreClaim): StoreWhere[] {
    const { due, until } = claim.paths;
    return [
      ...(claim.where ?? []),
      { path: due, op: 'lte', values: [claim.now] },
      {
        or: [
          [{ path: until, op: 'undefined' }],
          [{ path: until, op: 'null' }],
          [{ path: until, op: 'lte', values: [claim.now] }],
        ],
      },
    ];
  }

  /** The body of a claimed record: its claim token and until written. */
  protected claimed(value: StoreValue, claim: StoreClaim): StoreValue {
    return storePatcher.apply(value, {
      set: { [claim.paths.token]: claim.token, [claim.paths.until]: claim.until },
    });
  }

  /**
   * Claims with a compare-and-set loop: reads the due records, writes each under the CAS it read
   * (a record another claimer took meanwhile fails its CAS and is left), and reads again while
   * records were lost and the limit is not reached. Adapters with a native way override it.
   */
  protected async writeClaim(claim: StoreClaim): Promise<StoreRecord[]> {
    const taken = new Set<string>();
    try {
      return await this._claimByCompareAndSet(claim, taken);
    } catch (e) {
      await this._releasePartialClaim(claim, taken);
      throw e;
    }
  }

  private async _claimByCompareAndSet(
    claim: StoreClaim,
    taken: Set<string>,
  ): Promise<StoreRecord[]> {
    const check = this.store.transactionCheck();
    const where = this.claimWhere(claim);
    const claimed: StoreRecord[] = [];
    for (let round = 0; round < CLAIM_ROUNDS && claimed.length < claim.limit; round++) {
      const found = await this.readQuery({
        where,
        orderBy: [{ path: claim.paths.due, direction: 'asc' }],
        limit: claim.limit - claimed.length,
        isConsistent: true,
      });
      let lost = 0;
      for (const record of found) {
        // A copy read from an index can lag behind the record; its body decides.
        if (taken.has(record.key) || !storeMatcher.matches(record.value, where)) {
          continue;
        }
        const value = this.claimed(record.value, claim);
        check();
        try {
          const cas = await this.writeReplace(
            record.key,
            value,
            record.cas === undefined ? {} : { cas: record.cas },
          );
          taken.add(record.key);
          claimed.push(
            cas === undefined ? { key: record.key, value } : { key: record.key, value, cas },
          );
        } catch (e) {
          if (!(e instanceof StoreChangedError || e instanceof StoreMissingError)) {
            // Its write may have reached the store before the response was lost.
            taken.add(record.key);
            throw e;
          }
          lost++;
        }
      }
      if (lost === 0 || found.length === 0) {
        break;
      }
    }
    return claimed;
  }

  private async _releasePartialClaim(claim: StoreClaim, taken: ReadonlySet<string>): Promise<void> {
    const { token, until } = claim.paths;
    const ownership: StoreCondition[] = [
      { path: token, op: 'eq', values: [claim.token] },
      { path: until, op: 'eq', values: [claim.until] },
    ];
    await Promise.all(
      [...taken].map(async (key) => {
        try {
          const record = await this.readOne(key);
          if (record?.cas !== undefined && storeMatcher.matches(record.value, ownership)) {
            await this.writePatch(key, { unset: [token, until] }, { cas: record.cas });
          }
        } catch (e) {
          if (!(e instanceof StoreChangedError || e instanceof StoreMissingError)) {
            log.warn('a partial record claim could not be released', BaseError.cast(e), {
              store: this.store.name,
              collection: this.name,
              key,
            });
          }
        }
      }),
    );
  }

  /**
   * Sweeps: reads the expired records in batches and removes each under the CAS it read, until a
   * batch removes nothing more. Adapters with a native way override it.
   */
  protected async writeExpire(path: string, now: number): Promise<number> {
    const where: StoreWhere[] = [{ path, op: 'lte', values: [now] }];
    let removed = 0;
    for (;;) {
      const found = await this.readQuery({ where, limit: SWEEP_BATCH, isConsistent: true });
      let round = 0;
      for (const record of found) {
        if (!storeMatcher.matches(record.value, where)) {
          continue;
        }
        try {
          await this.writeRemove(record.key, record.cas === undefined ? {} : { cas: record.cas });
          round++;
        } catch (e) {
          if (!(e instanceof StoreChangedError || e instanceof StoreMissingError)) {
            throw e;
          }
        }
      }
      removed += round;
      if (found.length < SWEEP_BATCH || round === 0) {
        return removed;
      }
    }
  }
  /** Creates a checked index unless it exists. */
  protected abstract writeIndex(index: StoreIndex): Promise<void>;

  private _claim(claim: StoreClaim): void {
    const { due, token, until } = claim.paths;
    [due, token, until].forEach((p) => storeCheck.path(p));
    storeCheck.query({ where: claim.where ?? [] });
    if (
      !Number.isSafeInteger(claim.limit) ||
      claim.limit < 1 ||
      claim.limit > STORE_MAX_CLAIM ||
      !Number.isFinite(claim.now) ||
      !Number.isFinite(claim.until) ||
      claim.until <= claim.now ||
      claim.token === '' ||
      new Set([due, token, until]).size !== 3
    ) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-claim',
        `A claim of ${this.name} takes 1 to ${String(STORE_MAX_CLAIM)} records, a token, three different paths and an until after now`,
        {
          collection: this.name,
          limit: claim.limit,
          paths: claim.paths,
          hint: 'A claim holds a record until a time in the future; one without a token or with a limit out of range claims nothing useful.',
          fix: "Call claimDue({ paths: { due: 'dueAt', token: 'claim', until: 'claimUntil' }, now, token: randomUUID(), until: now + 30_000, limit: 10 }).",
        },
      );
    }
  }

  private _key(key: string): void {
    if (key === '' || Buffer.byteLength(key) > MAX_KEY_BYTES) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-key',
        `A record key is not empty and at most ${String(MAX_KEY_BYTES)} bytes`,
        {
          collection: this.name,
          key,
          hint: 'Every store limits the length of a document key; an empty key names no record.',
          fix: 'Check the id before the call (an empty route param); keep ids and isolation values short, a UUID fits.',
        },
      );
    }
  }

  private _value(value: StoreValue): void {
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-value',
        `A record of ${this.name} is a JSON object`,
        {
          collection: this.name,
          hint: 'Stores keep each record as one document with named fields, never an array or a plain value.',
          fix: 'Write an object: insert(key, { name: ... }); wrap a list in a field: { items: [...] }.',
        },
      );
    }
  }

  /** `_guarded` of a write: none after the open transaction of the call ended (`transactionCheck`). */
  private _written<T>(op: string, call: () => Promise<T>): Promise<T> {
    const check = this.store.transactionCheck();
    return this._guarded(op, () => {
      check();
      return call();
    });
  }

  private async _guarded<T>(op: string, call: () => Promise<T>): Promise<T> {
    await this.store.ensureOpen();
    if (!this.store.isConnected) {
      throw new StoreUnavailableError({
        connection: this.store.name,
        driver: this.store.tech,
        collection: this.name,
        op,
      });
    }
    try {
      return await call();
    } catch (e) {
      if (e instanceof BaseError) {
        throw e;
      }
      throw StoreFailedError.from(e, {
        connection: this.store.name,
        driver: this.store.tech,
        collection: this.name,
        op,
      });
    }
  }
}
